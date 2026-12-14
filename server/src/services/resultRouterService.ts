import prisma from "../lib/prisma";
import { logger } from "../utils/logger";
import { createInboxItems, type InboxCreateInput } from "./inboxService";
import { applyMentionQuota } from "./mentionQuota";
import type { IoLike } from "../types/io";

interface TaskRouterShape {
  id: string;
  title: string;
  assignedTo: string;
  reviewedBy: string | null;
  status: string;
  createdAt: Date;
  attachments: Array<{ filename: string; size: number | null }>;
}

interface ProjectRouterShape {
  id: string;
  name: string;
  ownerId: string;
  roomId: string | null;
}

interface ResultRouterOptions {
  io: IoLike;
  taskId: string;
  projectId: string;
  oldStatus: string;
  newStatus: string;
  updatedBy: string;
  updatedByUserType: string;
}

export async function onTaskStatusChanged(
  options: ResultRouterOptions,
): Promise<void> {
  const { io, taskId, projectId, oldStatus, newStatus, updatedBy, updatedByUserType } =
    options;

  try {
    const [task, project] = await Promise.all([
      prisma.task.findUnique({
        where: { id: taskId },
        select: {
          id: true,
          title: true,
          assignedTo: true,
          reviewedBy: true,
          status: true,
          createdAt: true,
          attachments: {
            select: { filename: true, size: true },
            orderBy: { createdAt: "desc" as const },
            take: 5,
          },
        },
      }),
      prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, name: true, ownerId: true, roomId: true },
      }),
    ]);

    if (!task || !project || !project.roomId) return;

    if (oldStatus === newStatus) return;

    const assignee = await prisma.user.findUnique({
      where: { id: task.assignedTo },
      select: { username: true, displayName: true },
    });
    const assigneeName = assignee ? `@${assignee.username}` : task.assignedTo;

    if (newStatus === "in_review") {
      await handleInReview({ io, task, project, assigneeName, updatedBy, updatedByUserType });
    } else if (newStatus === "done") {
      await handleDone({ io, task, project, assigneeName, updatedBy, updatedByUserType });
    }
  } catch (err) {
    logger.error("Result router error:", err);
  }
}

export interface ReviewReadySummaryInput {
  taskTitle: string;
  assigneeName: string;
  reviewerName?: string | null;
  attachmentLines?: string | null;
}

/**
 * Builds the "ready for review" system-message content. Extracted verbatim
 * from `handleInReview` (no behaviour change) so tests can drive this exact
 * template instead of a hand-written copy: the line break before
 * "Bearbeitet von" is unconditional, present regardless of the reviewer or
 * attachment fields, which is the premise the attachment-filename backfill's
 * CHANGELOG decision relies on for `messages.content`.
 */
export function buildReviewReadySummary(input: ReviewReadySummaryInput): string {
  const { taskTitle, assigneeName, reviewerName, attachmentLines } = input;
  let content = `Task "${taskTitle}" ist bereit fuer Review.\nBearbeitet von: ${assigneeName}`;
  if (reviewerName) content += ` | Reviewer: ${reviewerName}`;
  if (attachmentLines) content += `\nAnhaenge: ${attachmentLines}`;
  return content;
}

async function handleInReview(ctx: {
  io: IoLike;
  task: TaskRouterShape;
  project: ProjectRouterShape;
  assigneeName: string;
  updatedBy: string;
  updatedByUserType: string;
}) {
  const { io, task, project, assigneeName, updatedBy, updatedByUserType } = ctx;

  const attachmentLines =
    task.attachments.length > 0
      ? task.attachments
          .map((a) => `${a.filename} (${formatBytes(a.size)})`)
          .join(", ")
      : null;

  let reviewerName = "";
  if (task.reviewedBy) {
    const reviewer = await prisma.user.findUnique({
      where: { id: task.reviewedBy },
      select: { username: true },
    });
    reviewerName = reviewer ? `@${reviewer.username}` : task.reviewedBy;
  }

  const content = buildReviewReadySummary({
    taskTitle: task.title,
    assigneeName,
    reviewerName,
    attachmentLines,
  });

  await postSystemMessage(io, project.roomId!, content, updatedBy, updatedByUserType);

  if (task.reviewedBy) {
    await safeCreateInboxItems({
      recipientIds: [task.reviewedBy],
      actorId: updatedBy,
      type: "task.review_requested",
      title: "Task ready for review",
      message: task.title,
      link: `/projects/${project.id}`,
      projectId: project.id,
      taskId: task.id,
      io,
    });
  }
}

async function handleDone(ctx: {
  io: IoLike;
  task: TaskRouterShape;
  project: ProjectRouterShape;
  assigneeName: string;
  updatedBy: string;
  updatedByUserType: string;
}) {
  const { io, task, project, assigneeName, updatedBy, updatedByUserType } = ctx;

  const durationMs = Date.now() - new Date(task.createdAt).getTime();
  const duration = formatDuration(durationMs);

  const content = `Task "${task.title}" abgeschlossen.\nBearbeitet von: ${assigneeName} | Dauer: ${duration}`;
  await postSystemMessage(io, project.roomId!, content, updatedBy, updatedByUserType);

  await safeCreateInboxItems({
    recipientIds: [project.ownerId],
    actorId: updatedBy,
    type: "task.completed",
    title: "Task completed",
    message: task.title,
    link: `/projects/${project.id}`,
    projectId: project.id,
    taskId: task.id,
    io,
  });
}

async function postSystemMessage(
  io: IoLike,
  roomId: string,
  content: string,
  senderId: string,
  senderUserType: string,
): Promise<void> {
  try {
    const quota = await applyMentionQuota(prisma, {
      senderId,
      senderUserType,
      roomId,
      content,
    });
    // Over the daily limit the summary is still posted, but with its mentions
    // defused so the gateway wakes no agent and no further credit is spent: each
    // "@" that mentionsHandle's rule 1 could read as the start of a handle (at
    // the start of the text, or not right after a character of [A-Za-z0-9_.-])
    // is replaced by U+FF20, so neither a handle this server built nor one a user
    // put in the task title is read as a handle any more. An "@" rule 1 already
    // excludes, as in an e-mail (a@b.de) or a name (logo@2x.png), stays exactly
    // as it is: it is never part of a mention, so it cannot wake an agent and is
    // left untouched. The warning threshold has no channel here: this posts as
    // the system, returns nothing to the sender and never emits
    // "mention:warning", so it is dropped.
    const body = quota.allowed ? content : defuseMentions(content);

    const message = await prisma.message.create({
      data: {
        content: body,
        senderId,
        roomId,
        messageType: "SYSTEM",
      },
      include: {
        sender: {
          select: {
            id: true,
            username: true,
            displayName: true,
            userType: true,
            avatar: true,
          },
        },
        reactions: {
          include: { user: { select: { username: true, displayName: true } } },
        },
      },
    });

    if (io) {
      io.to(roomId).emit("message:new", message);
    }

    await prisma.room.update({
      where: { id: roomId },
      data: { lastActivity: new Date(), messageCount: { increment: 1 } },
    });
  } catch (err) {
    logger.error("Failed to post system message:", err);
  }
}

/**
 * Renders every mention in a system message ineffective without disturbing text
 * that is not a mention. Each "@" that mentionsHandle's rule 1 could read as the
 * start of a handle (at the start of the text, or not immediately after a
 * character of [A-Za-z0-9_.-]) is replaced by U+FF20 (FULLWIDTH COMMERCIAL AT),
 * which mentionsHandle does not match, so no handle it is given is found any
 * more. An "@" that rule 1 already excludes, as in an e-mail (a@b.de) or a name
 * (logo@2x.png), stays byte-identical: it is never read as a mention, so leaving
 * it cannot wake an agent. Replacing an "@" with a character that is neither "@"
 * nor a handle character cannot create a mention either, so no agent is ever
 * woken. Used when the sender's daily mention quota is spent but the status
 * summary must still be posted (best effort: the status change itself never
 * depends on it).
 */
function defuseMentions(content: string): string {
  return content.replace(/(?<![A-Za-z0-9_.-])@/g, "\uFF20");
}

async function safeCreateInboxItems(input: InboxCreateInput): Promise<void> {
  try {
    await createInboxItems(input);
  } catch (err) {
    logger.error("Result router inbox error:", err);
  }
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "weniger als 1 Minute";
  if (minutes < 60) return `${minutes} Minute${minutes === 1 ? "" : "n"}`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours < 24) return `${hours} Std ${remainingMinutes} Min`;
  const days = Math.floor(hours / 24);
  return `${days} Tag${days === 1 ? "" : "e"}`;
}
