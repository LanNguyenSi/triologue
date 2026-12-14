import { PrismaClient, PluginModuleRun, Prisma } from "@prisma/client";
import { Server } from "socket.io";
import { pluginManager } from "./manager";
import {
  MAX_AI_CONTEXT_SERIALIZED_LENGTH,
  MAX_MESSAGE_CONTENT_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  truncateSurrogateSafe,
} from "../utils/validation";

export type ModuleRunStatus = "started" | "completed" | "failed";

interface ModuleContextInput {
  pluginId: string;
  moduleKey: string;
  projectId: string;
  roomId: string;
  startedBy: string;
  runInput?: Record<string, unknown>;
  moduleConfig?: Record<string, unknown>;
}

interface ModuleRuntimeServices {
  prisma: PrismaClient;
  io: Server | null;
}

const SYSTEM_SENDER_ID = "gateway-system";

function normalizeUsedMemoryIds(value: unknown): string[] {
  const ids: string[] = [];
  const add = (raw: unknown) => {
    const id = String(raw || "").trim();
    if (!id || ids.includes(id)) return;
    ids.push(id.slice(0, 80));
  };

  if (Array.isArray(value)) {
    for (const item of value) add(item);
  } else if (typeof value === "string") {
    for (const item of value.split(/,|\n/)) add(item);
  }

  return ids.slice(0, 80);
}

function toStatusEmoji(status: ModuleRunStatus): string {
  if (status === "completed") return "✅";
  if (status === "failed") return "❌";
  return "🚀";
}

export async function ensureModuleInstance(
  services: ModuleRuntimeServices,
  input: ModuleContextInput,
) {
  const key = {
    pluginId: input.pluginId,
    moduleKey: input.moduleKey,
    projectId: input.projectId,
    roomId: input.roomId,
  };

  const existing = await services.prisma.pluginModuleInstance.findUnique({
    where: {
      pluginId_moduleKey_projectId_roomId: key,
    },
  });

  if (existing) {
    return existing;
  }

  try {
    return await services.prisma.pluginModuleInstance.create({
      data: {
        ...key,
        config: (input.moduleConfig || {}) as Prisma.InputJsonObject,
        createdBy: input.startedBy,
      },
    });
  } catch (error) {
    // Parallel run race: unique (pluginId, moduleKey, projectId, roomId) hit.
    if ((error as { code?: string })?.code === "P2002") {
      const instance = await services.prisma.pluginModuleInstance.findUnique({
        where: {
          pluginId_moduleKey_projectId_roomId: key,
        },
      });
      if (instance) return instance;
    }
    throw error;
  }
}

export async function createModuleRun(
  services: ModuleRuntimeServices,
  moduleInstanceId: string,
  input: ModuleContextInput,
) {
  const run = await services.prisma.pluginModuleRun.create({
    data: {
      moduleInstanceId,
      pluginId: input.pluginId,
      moduleKey: input.moduleKey,
      projectId: input.projectId,
      roomId: input.roomId,
      status: "started",
      runInput: (input.runInput || {}) as Prisma.InputJsonObject,
      usedMemoryIds: normalizeUsedMemoryIds(input.runInput?.usedMemoryIds),
      startedBy: input.startedBy,
    },
  });

  await pluginManager.emit("module.run.started", {
    pluginId: input.pluginId,
    moduleKey: input.moduleKey,
    moduleInstanceId,
    runId: run.id,
    projectId: input.projectId,
    roomId: input.roomId,
    startedBy: input.startedBy,
  });

  return run;
}

export async function completeModuleRun(
  services: ModuleRuntimeServices,
  run: PluginModuleRun,
  output: Record<string, unknown>,
  summary?: string,
) {
  const usedMemoryIds = normalizeUsedMemoryIds(output?.usedMemoryIds || run.usedMemoryIds);
  const updated = await services.prisma.pluginModuleRun.update({
    where: { id: run.id },
    data: {
      status: "completed",
      runOutput: (output || {}) as Prisma.InputJsonValue,
      usedMemoryIds,
      completedAt: new Date(),
    },
  });

  await pluginManager.emit("module.run.completed", {
    pluginId: run.pluginId,
    moduleKey: run.moduleKey,
    moduleInstanceId: run.moduleInstanceId,
    runId: run.id,
    projectId: run.projectId,
    roomId: run.roomId,
    startedBy: run.startedBy,
    summary,
  });

  return updated;
}

export async function failModuleRun(
  services: ModuleRuntimeServices,
  run: PluginModuleRun,
  error: unknown,
) {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Run failed";

  const updated = await services.prisma.pluginModuleRun.update({
    where: { id: run.id },
    data: {
      status: "failed",
      errorText: message,
      completedAt: new Date(),
    },
  });

  await pluginManager.emit("module.run.failed", {
    pluginId: run.pluginId,
    moduleKey: run.moduleKey,
    moduleInstanceId: run.moduleInstanceId,
    runId: run.id,
    projectId: run.projectId,
    roomId: run.roomId,
    startedBy: run.startedBy,
    error: message,
  });

  return updated;
}

// The aiContext card bound: the card is stored as serialised JSON, so the
// bound measures JSON.stringify(card). The summary (caller text) is cut
// first, and cutting its raw form shrinks the serialised card by at least
// as much, so one re-check closes the bound. When even an empty summary
// would not fit (large details), the details are replaced by a
// surrogate-safe prefix of their serialisation under `details.truncated`.
// The summary stays whole in that case, unless it alone would already
// overrun the bound with empty details, which keeps the earlier cut (the
// summary is emptied and the details take the room). The prefix length is
// found by search against the finished card: escapes (quotes, backslashes)
// grow when the prefix is embedded as a string, so a raw-character budget
// cannot know the serialised cost, while the serialised length of the card
// never shrinks as the prefix grows. The result is the longest prefix whose
// card fits, so one more character would overrun the bound.
function boundCard(card: Record<string, unknown>): Record<string, unknown> {
  let over = JSON.stringify(card).length - MAX_AI_CONTEXT_SERIALIZED_LENGTH;
  if (over <= 0) return card;

  const fullSummary = card.summary as string;
  card.summary = truncateSurrogateSafe(fullSummary, Math.max(0, fullSummary.length - over));
  over = JSON.stringify(card).length - MAX_AI_CONTEXT_SERIALIZED_LENGTH;
  if (over <= 0) return card;

  // The summary cut above emptied the summary and the card is still over,
  // so the details carry the bound.
  const detailsJson = JSON.stringify(card.details);
  const cardWith = (summary: string, prefix: string): Record<string, unknown> => ({
    ...card,
    summary,
    details: { truncated: prefix },
  });
  const fits = (candidate: Record<string, unknown>): boolean =>
    JSON.stringify(candidate).length <= MAX_AI_CONTEXT_SERIALIZED_LENGTH;

  const summary = fits(cardWith(fullSummary, "")) ? fullSummary : "";

  // Every kept character costs at least one serialised character, so no
  // prefix longer than the bound can fit. Binary search for the largest
  // length whose surrogate-safe prefix fits.
  let low = 0;
  let high = Math.min(detailsJson.length, MAX_AI_CONTEXT_SERIALIZED_LENGTH);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cardWith(summary, truncateSurrogateSafe(detailsJson, mid)))) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return cardWith(summary, truncateSurrogateSafe(detailsJson, low));
}

export async function postModuleRunCard(
  services: ModuleRuntimeServices,
  params: {
    roomId: string;
    startedBy: string;
    pluginId: string;
    moduleKey: string;
    runId: string;
    moduleInstanceId: string;
    status: ModuleRunStatus;
    summary: string;
    details?: Record<string, unknown>;
  },
) {
  const systemUser = await services.prisma.user.findUnique({
    where: { id: SYSTEM_SENDER_ID },
    select: { id: true },
  });
  const senderId = systemUser?.id || params.startedBy;

  // The summary and details are caller text, so both writes are bounded
  // here (message-writer: bounded here): the content is cut to
  // MAX_MESSAGE_CONTENT_LENGTH and the aiContext card to
  // MAX_AI_CONTEXT_SERIALIZED_LENGTH serialised (boundCard). Every cut is
  // surrogate-safe (truncateSurrogateSafe), so no cut creates a lone
  // surrogate; the card's fixed fields (plugin/module/instance/run
  // ids, status, timestamp) carry no caller text and are stored as they
  // are.
  const contentPrefix = `${toStatusEmoji(params.status)} [${params.pluginId}/${params.moduleKey}] `;
  const summary = truncateSurrogateSafe(
    params.summary,
    Math.max(0, MAX_MESSAGE_CONTENT_LENGTH - contentPrefix.length),
  );
  const content = `${contentPrefix}${summary}`;

  const buildCard = (summaryText: string, detailsValue: unknown): Record<string, unknown> => ({
    version: 1,
    type: "module.run.card",
    pluginId: params.pluginId,
    moduleKey: params.moduleKey,
    moduleInstanceId: params.moduleInstanceId,
    runId: params.runId,
    status: params.status,
    summary: summaryText,
    details: detailsValue,
    timestamp: new Date().toISOString(),
  });

  const card = boundCard(buildCard(summary, params.details || {}));

  const message = await services.prisma.message.create({
    data: {
      content,
      roomId: params.roomId,
      senderId,
      messageType: "SYSTEM",
      aiContext: card as Prisma.InputJsonValue,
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
      reactions: true,
      attachments: true,
    },
  });

  if (services.io) {
    services.io.to(params.roomId).emit("message:new", message);
  }

  return message;
}

export async function createOrReuseSyncedTask(
  services: ModuleRuntimeServices,
  params: {
    projectId: string;
    roomId: string;
    moduleRunId: string;
    syncKey: string;
    title: string;
    description?: string;
    assignedTo: string;
    priority?: string;
    status?: string;
    usedMemoryIds?: string[];
  },
) {
  const existingSync = await services.prisma.pluginTaskSync.findUnique({
    where: { projectId_syncKey: { projectId: params.projectId, syncKey: params.syncKey } },
  });

  if (existingSync) {
    const existingTask = await services.prisma.task.findUnique({
      where: { id: existingSync.taskId },
    });
    if (existingTask) {
      const additionalMemoryIds = normalizeUsedMemoryIds(params.usedMemoryIds);
      if (additionalMemoryIds.length > 0) {
        const mergedMemoryIds = Array.from(
          new Set([...(existingTask.usedMemoryIds || []), ...additionalMemoryIds]),
        ).slice(0, 80);
        if (mergedMemoryIds.length !== (existingTask.usedMemoryIds || []).length) {
          const updatedTask = await services.prisma.task.update({
            where: { id: existingTask.id },
            data: { usedMemoryIds: mergedMemoryIds },
          });
          return { task: updatedTask, reused: true };
        }
      }
      return { task: existingTask, reused: true };
    }
  }

  const usedMemoryIds = normalizeUsedMemoryIds(params.usedMemoryIds);
  // The caller builds titles from request text (a run title, a screening
  // criterion), so the write is cut to MAX_TASK_TITLE_LENGTH, surrogate-safe
  // (truncateSurrogateSafe), the bound the task routes measure their title
  // against; a shorter title is stored byte-identical.
  // NOTE: createdBy was missing here before (latent bug masked by `any` cast).
  // Using assignedTo as the creator since it carries the acting user's id.
  const task = await services.prisma.task.create({
    data: {
      projectId: params.projectId,
      createdBy: params.assignedTo,
      title: truncateSurrogateSafe(params.title, MAX_TASK_TITLE_LENGTH),
      description: params.description || "",
      assignedTo: params.assignedTo,
      priority: params.priority || "medium",
      status: params.status || "todo",
      usedMemoryIds,
    },
  });

  try {
    await services.prisma.pluginTaskSync.create({
      data: {
        projectId: params.projectId,
        roomId: params.roomId,
        moduleRunId: params.moduleRunId,
        syncKey: params.syncKey,
        taskId: task.id,
      },
    });
    return { task, reused: false };
  } catch (error) {
    // Parallel run race: unique (projectId, syncKey) hit.
    if ((error as { code?: string })?.code === "P2002") {
      const sync = await services.prisma.pluginTaskSync.findUnique({
        where: { projectId_syncKey: { projectId: params.projectId, syncKey: params.syncKey } },
      });
      if (sync) {
        const syncedTask = await services.prisma.task.findUnique({
          where: { id: sync.taskId },
        });
        if (syncedTask) return { task: syncedTask, reused: true };
      }
    }
    throw error;
  }
}
