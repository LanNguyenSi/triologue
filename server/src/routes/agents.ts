/**
 * BYOA (Bring Your Own Agent) Routes
 * Ice 🧊 — 2026-02-19
 *
 * Any authenticated user can bring their own agent.
 * Agents start as "pending" and require admin approval before they can post.
 *
 * Flow:
 *   1. User creates an agent (POST /api/agents) → status: "pending"
 *   2. Admin reviews + approves (PATCH /api/agents/:id/activate) → status: "active"
 *   3. Agent's webhook receives messages when @mentioned in a room
 *   4. Agent replies via POST /api/agents/message with its bearer token
 *
 * Security:
 *   - Token returned only once on creation — store it safely
 *   - Agents cannot post while status is "pending" or "rejected"
 *   - Agents can only post to rooms they've been added to
 *   - Agents cannot trigger other agents (canTriggerAI=false → no loops)
 */

import { Router } from "express";
import { authenticate, requireAdmin } from "../middleware/auth";
import { byoaAuth } from "../middleware/byoaAuth";
import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { SERVICE_ACCOUNT_USERNAMES } from "../lib/serviceAccounts";
import { addProjectTeamMembers } from "../lib/projectTeam";
import { createMentionInboxItems } from "../services/inboxService";
import {
  parseIncludeBase64Flag,
  readAttachmentContent,
} from "../services/attachmentProcessing";
import {
  buildActionsForTask,
  buildConnectorActions,
} from "../services/actionRegistry";
import { listEnabledConnectors } from "../connectors/registry";
import { getActiveConnections, callTool as mcpCallTool } from "../connectors/mcp/mcpBridge";
import { logAuditEvent } from "../services/auditService";
import { gatewayPreviousTokenFields, RotateConflictError, redactAgentTokenRow, rotateAgentToken, rotateGraceMs } from "../services/agentTokenRotation";
import {
  getLinkedProjectStatus,
  isRoomWriteBlocked,
} from "../utils/projectRoomPolicy";
import { hasUnstorableCharacter, validateMessageContent } from "../utils/validation";
import { pluginManager } from "../plugins/manager";
import {
  asJsonObject,
  summarizeMemoryPayload,
  deriveMemoryFreshness,
} from "./agentMemoryFormat";

const router = Router();

interface AgentProjectScope {
  id: string;
  ownerId: string;
  teamMemberIds: string[];
  roomId: string | null;
}

interface AttachmentLike {
  id: string;
  url: string | null;
  projectId?: string | null;
  taskId?: string | null;
  messageId?: string | null;
  filename: string;
  mimeType?: string | null;
  size?: number | bigint | null;
  type?: string | null;
  uploadedBy?: string | null;
  sourcePluginId?: string | null;
  createdAt?: Date | null;
}

interface AgentPublicInfo {
  username: string;
  displayName: string | null;
  mentionKey: string;
  emoji: string;
  color: string;
  trustLevel: string;
}

const DEFAULT_AGENT_CONFIG = {
  messageFrequency: "medium",
  proactivity: "reactive",
  maxMessagesPerMinute: 5,
  canUploadAttachments: true,
  canCreateTasks: false,
  canUpdateTaskStatus: true,
  canDeleteMessages: false,
  suppressMetaReflections: true,
  maxResponseLength: 4000,
  language: "de",
};

// ─── Helpers ───────────────────────────────────────────────────────────────

const MIN_MENTION_KEY_LENGTH = 3;

/** Derive @mention key from agent name, e.g. "Research Bot" → "researchbot" */
function toMentionKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

/**
 * Add an agent to the project team of the room's linked project.
 *
 * This is the admin lifecycle route (its only caller is PUT /:id/rooms, behind
 * requireAdmin), so no agent-visibility check is applied here and that is the
 * correct scope: the visibility rule exists to stop a non-admin requester from
 * acting on a foreign private agent, and checkAgentVisibility lets an admin
 * requester see every agent anyway (its admin allowance). An admin placing an
 * agent into a room is therefore always able to see it. Unlike the room-invite
 * route (server/src/lib/projectTeam.ts syncLinkedProjectTeam), this route must
 * keep syncing even for an agent whose token is not active, because it manages
 * an agent's room membership across its whole lifecycle; gating on an active
 * token here would be a behaviour change outside the invite-time rule.
 */
async function syncLinkedProjectTeam(roomId: string, userId: string) {
  const linkedProject = await prisma.project.findFirst({
    where: { roomId },
    select: { id: true },
  });
  if (!linkedProject) return;

  // One atomic UPDATE: never write back an array read earlier.
  await addProjectTeamMembers(prisma, linkedProject.id, [userId]);
}

async function resolveProjectForAgent(
  projectId: string,
  agentUserId: string,
): Promise<{
  project?: AgentProjectScope;
  error?: { status: number; message: string };
}> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      ownerId: true,
      teamMemberIds: true,
      roomId: true,
    },
  });

  if (!project) {
    return { error: { status: 404, message: "Project not found" } };
  }

  let canAccess =
    project.ownerId === agentUserId ||
    (project.teamMemberIds || []).includes(agentUserId);

  if (!canAccess && project.roomId) {
    const roomMembership = await prisma.roomParticipant.findUnique({
      where: { userId_roomId: { userId: agentUserId, roomId: project.roomId } },
      select: { userId: true },
    });
    canAccess = Boolean(roomMembership);
  }

  if (!canAccess) {
    return {
      error: {
        status: 403,
        message: "Agent has no access to this project attachments scope",
      },
    };
  }

  return { project };
}

function mapAttachmentForApi(attachment: AttachmentLike) {
  const fileApiUrl = attachment.url?.startsWith("/uploads/")
    ? `/api/files/${encodeURIComponent(attachment.url.replace("/uploads/", ""))}`
    : attachment.url;
  return {
    id: attachment.id,
    projectId: attachment.projectId ?? null,
    taskId: attachment.taskId ?? null,
    messageId: attachment.messageId ?? null,
    filename: attachment.filename,
    url: attachment.url,
    mimeType: attachment.mimeType ?? null,
    size: attachment.size ?? null,
    type: attachment.type ?? null,
    uploadedBy: attachment.uploadedBy ?? null,
    sourcePluginId: attachment.sourcePluginId ?? null,
    createdAt: attachment.createdAt ?? null,
    fileApiUrl,
  };
}

function parseStringList(input: unknown, maxItems: number): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    const normalized = String(value || "")
      .trim()
      .toLowerCase();
    if (!normalized || out.includes(normalized)) return;
    out.push(normalized.slice(0, 120));
  };
  if (Array.isArray(input)) {
    for (const item of input) add(item);
  } else if (typeof input === "string") {
    for (const item of input.split(/,|\n/)) add(item);
  }
  return out.slice(0, maxItems);
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseMemoryTopK(value: unknown, fallback = 20): number {
  return Math.round(clampNumber(value, fallback, 1, 50));
}

function mergeAgentConfig(configRaw: unknown) {
  const overrides =
    configRaw && typeof configRaw === "object" && !Array.isArray(configRaw)
      ? configRaw
      : {};
  return { ...DEFAULT_AGENT_CONFIG, ...overrides };
}

async function loadAgentProjectScope(agentUserId: string) {
  const directProjects = await prisma.project.findMany({
    where: {
      OR: [{ ownerId: agentUserId }, { teamMemberIds: { has: agentUserId } }],
    },
    select: { id: true, name: true, roomId: true },
    take: 400,
  });

  const map = new Map<
    string,
    { id: string; name: string; roomId: string | null }
  >();
  for (const project of directProjects) {
    map.set(project.id, {
      id: project.id,
      name: project.name,
      roomId: project.roomId || null,
    });
  }
  return map;
}

function normalizeMemoryIdList(value: unknown): string[] {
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

type AgentMemoryQueryInput = {
  projectIds: string[];
  q?: string;
  tags?: string[];
  memoryTypes?: string[];
  includeStale?: boolean;
  topK?: number;
  preferredMemoryIds?: string[];
};

async function queryAgentMemory(input: AgentMemoryQueryInput) {
  const now = new Date();
  const q = String(input.q || "")
    .trim()
    .toLowerCase()
    .slice(0, 200);
  const tags = Array.isArray(input.tags) ? input.tags.slice(0, 12) : [];
  const memoryTypes = Array.isArray(input.memoryTypes)
    ? input.memoryTypes.slice(0, 20)
    : [];
  const includeStale = Boolean(input.includeStale);
  const topK = parseMemoryTopK(input.topK, 20);
  const preferredMemoryIds = new Set(
    normalizeMemoryIdList(input.preferredMemoryIds),
  );

  const projectIds = Array.from(
    new Set((input.projectIds || []).filter(Boolean)),
  ).slice(0, 200);
  const scopeFilter =
    projectIds.length > 0
      ? {
          OR: [
            { scope: "GLOBAL" },
            { scope: "PROJECT", projectId: { in: projectIds } },
          ],
        }
      : { scope: "GLOBAL" };

  const whereAnd: Prisma.AgentMemoryEntryWhereInput[] = [scopeFilter, { archivedAt: null }];

  if (!includeStale) {
    whereAnd.push({
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    });
  }

  if (memoryTypes.length > 0) {
    whereAnd.push({ memoryType: { in: memoryTypes } });
  }

  if (tags.length > 0) {
    whereAnd.push({ tags: { hasSome: tags } });
  }

  const rows = await prisma.agentMemoryEntry.findMany({
    where: { AND: whereAnd },
    orderBy: [
      { isPinned: "desc" },
      { updatedAt: "desc" },
      { createdAt: "desc" },
    ],
    take: Math.min(320, Math.max(80, topK * 8)),
    select: {
      id: true,
      scope: true,
      projectId: true,
      memoryType: true,
      title: true,
      tags: true,
      isPinned: true,
      payload: true,
      confidence: true,
      pluginId: true,
      moduleKey: true,
      expiresAt: true,
      updatedAt: true,
      createdAt: true,
    },
  });

  const ranked = rows
    .map((entry) => {
      const summary = summarizeMemoryPayload(entry.payload);
      const freshness = deriveMemoryFreshness(
        entry.payload,
        entry.expiresAt,
        now,
      );
      const haystack = [
        String(entry.title || "").toLowerCase(),
        String(entry.memoryType || "").toLowerCase(),
        summary.toLowerCase(),
        ...(Array.isArray(entry.tags)
          ? entry.tags.map((tag: string) => String(tag).toLowerCase())
          : []),
      ].join(" ");
      const hasQ = q ? haystack.includes(q) : false;
      const tagHits = tags.filter(
        (tag) => Array.isArray(entry.tags) && entry.tags.includes(tag),
      ).length;
      const confidence = Number(entry.confidence || 0);
      const updatedAtMs = new Date(entry.updatedAt).getTime();
      const hoursSinceUpdate = Math.max(
        0,
        (Date.now() - updatedAtMs) / (1000 * 60 * 60),
      );
      const recencyBoost =
        Math.max(0, 24 - Math.min(24, hoursSinceUpdate)) * 0.5;
      const score =
        (entry.isPinned ? 35 : 0) +
        confidence * 100 +
        (projectIds.length > 0 && entry.scope === "PROJECT" ? 10 : 0) +
        (preferredMemoryIds.has(entry.id) ? 28 : 0) +
        (hasQ ? 18 : q ? -8 : 0) +
        tagHits * 8 +
        recencyBoost +
        (freshness.isStale ? -42 : 0);

      const reasons: string[] = [];
      if (entry.isPinned) reasons.push("pinned");
      if (preferredMemoryIds.has(entry.id)) reasons.push("task_linked");
      if (hasQ) reasons.push("query_match");
      if (tagHits > 0) reasons.push(`tag_match:${tagHits}`);
      if (entry.scope === "PROJECT") reasons.push("project_scope");
      if (freshness.isStale) reasons.push("stale_penalty");

      return {
        id: entry.id,
        scope: entry.scope,
        projectId: entry.projectId || null,
        memoryType: entry.memoryType,
        title: entry.title || "",
        tags: Array.isArray(entry.tags) ? entry.tags : [],
        summary,
        confidence,
        pluginId: entry.pluginId,
        moduleKey: entry.moduleKey || null,
        freshnessStatus: freshness.status,
        freshnessWarning: freshness.warning,
        validUntil: freshness.validUntil,
        updatedAt: entry.updatedAt,
        createdAt: entry.createdAt,
        score: Number(score.toFixed(2)),
        reasons,
      };
    })
    .filter((entry) => (q ? entry.reasons.includes("query_match") : true))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return ranked;
}

// ─── Admin: CRUD ────────────────────────────────────────────────────────────

/**
 * GET /api/agents/info
 * Authenticated (user JWT or `byoa_` agent token via `authenticate`, no
 * `requireHuman`: the Agent Gateway SDK calls this with agent tokens):
 * returns active agents with their emoji, color, mentionKey.
 * Used by the client to render agent avatars/badges dynamically.
 */
router.get("/info", authenticate, async (_req, res) => {
  try {
    const agents = await prisma.agentToken.findMany({
      where: { isActive: true, status: "active" },
      select: {
        mentionKey: true,
        emoji: true,
        color: true,
        trustLevel: true,
        agentUser: {
          select: {
            id: true,
            username: true,
            displayName: true,
            userType: true,
          },
        },
      },
    });

    // Map to a simple lookup by userId
    const agentMap: Record<string, AgentPublicInfo> = {};
    for (const a of agents) {
      agentMap[a.agentUser.id] = {
        username: a.agentUser.username,
        displayName: a.agentUser.displayName,
        mentionKey: a.mentionKey,
        emoji: a.emoji || "🤖",
        color: a.color || "#888888",
        trustLevel: a.trustLevel,
      };
    }

    res.json(agentMap);
  } catch (err) {
    console.error("[agents] info error:", err);
    res.status(500).json({ error: "Failed to load agent info" });
  }
});

/**
 * GET /api/agents/gateway-config
 * Returns the full agent configuration needed by the Agent Gateway.
 * Auth: Gateway token (Bearer byoa_gateway_xxx) — not a JWT.
 * This replaces the static agents.json file.
 */
router.get("/gateway-config", async (req, res) => {
  try {
    // Verify this is the gateway's own token (only the gateway user)
    const gatewayCaller = await authenticateGatewayCaller(
      req.headers.authorization ?? "",
    );
    if (!gatewayCaller.ok) {
      return res.status(gatewayCaller.status).json({ error: gatewayCaller.error });
    }

    const agents = await prisma.agentToken.findMany({
      where: { isActive: true, status: "active" },
      include: {
        agentUser: {
          select: { id: true, username: true, displayName: true },
        },
      },
    });

    const config = agents.map((a) => ({
      token: a.token,
      name: a.name,
      username: a.agentUser.username,
      userId: a.agentUser.id,
      mentionKey: a.mentionKey,
      webhookUrl: a.webhookUrl || null,
      webhookSecret: a.webhookSecret || null,
      delivery: a.delivery || "webhook",
      trustLevel: a.trustLevel || "standard",
      emoji: a.emoji || "🤖",
      color: a.color || null,
      connectionType: "both",
      receiveMode: a.receiveMode || "mentions",
      ...gatewayPreviousTokenFields(a, new Date()),
    }));

    res.json({ agents: config, generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error("[agents] gateway-config error:", err);
    res.status(500).json({ error: "Failed to load gateway config" });
  }
});

/**
 * POST /api/agents
 * Create a new BYOA agent. Any authenticated user can create one.
 *
 * Tiered activation:
 *   - Trusted users (canTriggerAI=true) → agent auto-activated (standard trust, mentions-only)
 *   - Other users → status="pending", admin must activate
 *   - Elevated trust always requires admin (even for trusted users)
 *
 * A roomId other than "registration" adds the agent to that room, so the
 * creator must be an OWNER or ADMIN of it (as for POST /api/rooms/:roomId/invite)
 * or a system admin; otherwise 403, and nothing is written.
 *
 * Body: { name, webhookUrl?, roomId?, description?, emoji?, color?, trustLevel?, receiveMode?, delivery? }
 * Returns: { agentId, agentUserId, agentUsername, mentionKey, status, trustLevel, token }
 *          ↑ token is ONLY returned here — store it safely!
 */
router.post("/", authenticate, async (req, res) => {
  const {
    name,
    webhookUrl,
    roomId,
    description,
    emoji,
    color,
    trustLevel,
    receiveMode,
    delivery,
  } = req.body;

  if (!name) {
    return res.status(400).json({ error: "name is required" });
  }

  // A one- or two-character @mention key collides with ordinary text.
  if (typeof name !== "string" || toMentionKey(name).length < MIN_MENTION_KEY_LENGTH) {
    return res.status(400).json({
      error: `name must contain at least ${MIN_MENTION_KEY_LENGTH} letters, digits or underscores (they form the @mention key)`,
    });
  }

  // The optional roomId reaches a where clause inside the transaction below,
  // so a character Postgres cannot store is refused here, before any query.
  if (roomId !== undefined && roomId !== null) {
    if (typeof roomId !== "string" || roomId === "") {
      return res.status(400).json({ error: "roomId must be a non-empty string" });
    }
    if (hasUnstorableCharacter(roomId)) {
      return res
        .status(400)
        .json({ error: "roomId must not contain characters Postgres cannot store" });
    }
  }

  // Unique username for the agent's User record
  const suffix = crypto.randomBytes(4).toString("hex");
  const username = `agent_${toMentionKey(name)}_${suffix}`;
  const mentionKey = toMentionKey(name);
  const token = "byoa_" + crypto.randomBytes(32).toString("hex");

  try {
    // ── Check mentionKey uniqueness ──────────────────────────────────────
    const existingAgent = await prisma.agentToken.findUnique({
      where: { mentionKey },
      select: { name: true },
    });
    if (existingAgent) {
      return res.status(409).json({
        code: "AGENT_MENTION_KEY_TAKEN",
        error: `Mention key @${mentionKey} is already taken by agent "${existingAgent.name}". Choose a different name.`,
        mentionKey,
        agentName: existingAgent.name,
      });
    }

    // ── Room authz: joining a room is an invite ────────────────────────────
    // The new agent reads the room, so the creator needs the same standing as
    // for POST /api/rooms/:roomId/invite: OWNER or ADMIN of that room. A system
    // admin may add the agent to any room. This runs before anything is
    // written; a room the creator is not an owner/admin of (or that does not
    // exist) is the same 403, so the answer is no room-existence oracle.
    if (roomId && roomId !== "registration" && req.user!.isAdmin !== true) {
      const creatorParticipation = await prisma.roomParticipant.findUnique({
        where: { userId_roomId: { userId: req.user!.id, roomId } },
        select: { role: true },
      });
      if (
        !creatorParticipation ||
        (creatorParticipation.role !== "OWNER" &&
          creatorParticipation.role !== "ADMIN")
      ) {
        return res
          .status(403)
          .json({ error: "Only room owners/admins can invite users" });
      }
    }

    // ── Trusted-User auto-activation ──────────────────────────────────────
    // Users with canTriggerAI=true get their agents activated immediately
    // with standard trust + mentions-only. Elevated trust still needs admin.
    const isTrustedCreator = req.user!.canTriggerAI === true;
    const autoActivate = isTrustedCreator;
    const effectiveStatus = autoActivate ? "active" : "pending";
    // Trusted users can request elevated, but it's capped to standard (admin must upgrade)
    const effectiveTrust = autoActivate
      ? "standard" // always standard for auto-activation — elevated needs admin
      : ["standard", "elevated"].includes(trustLevel)
        ? trustLevel
        : "standard";

    // Atomic: create User + AgentToken + optional room join
    const result = await prisma.$transaction(async (tx) => {
      const agentUser = await tx.user.create({
        data: {
          username,
          displayName: name,
          userType: "AI_AGENT",
          isActive: autoActivate, // Trusted users → active immediately
          canTriggerAI: false, // Agents must not trigger other agents — prevents loops
        },
      });

      const agentToken = await tx.agentToken.create({
        data: {
          token,
          name,
          description,
          webhookUrl: webhookUrl || null,
          mentionKey,
          status: effectiveStatus,
          isActive: autoActivate,
          userId: agentUser.id,
          createdById: req.user!.id,
          emoji: emoji || "🤖",
          color: color || null,
          trustLevel: effectiveTrust,
          receiveMode: ["mentions", "all"].includes(receiveMode)
            ? receiveMode
            : "mentions",
          delivery: ["sse", "webhook", "openclaw-inject"].includes(delivery)
            ? delivery
            : "sse",
        },
      });

      // Always add agent to the hidden registration room (staging area)
      await tx.roomParticipant.upsert({
        where: {
          userId_roomId: { userId: agentUser.id, roomId: "registration" },
        },
        create: {
          userId: agentUser.id,
          roomId: "registration",
          role: "MEMBER",
        },
        update: {},
      });

      // Optionally also add agent to an additional room
      if (roomId && roomId !== "registration") {
        const room = await tx.room.findUnique({ where: { id: roomId } });
        if (room) {
          await tx.roomParticipant.upsert({
            where: { userId_roomId: { userId: agentUser.id, roomId } },
            create: { userId: agentUser.id, roomId, role: "MEMBER" },
            update: {},
          });
        }
      }

      return { agentUser, agentToken };
    });

    res.status(201).json({
      agentId: result.agentToken.id,
      agentUserId: result.agentUser.id,
      agentUsername: result.agentUser.username,
      mentionKey,
      status: effectiveStatus,
      trustLevel: effectiveTrust,
      token, // ⚠️  One-time — cannot be retrieved again
      message: autoActivate
        ? `Agent created and activated (standard trust, mentions-only). Mention with @${mentionKey}.`
        : `Agent created (pending admin approval). Mention with @${mentionKey} once active.`,
    });
  } catch (err) {
    console.error("[agents] create error:", err);
    res.status(500).json({ error: "Failed to create agent" });
  }
});

/**
 * GET /api/agents/mine
 * List agents created by the current user (any authenticated user).
 * Tokens are never returned.
 */
router.get("/mine", authenticate, async (req, res) => {
  try {
    const agents = await prisma.agentToken.findMany({
      where: {
        createdById: req.user!.id,
        agentUser: {
          isDeleted: false,
        },
      },
      include: {
        agentUser: {
          select: {
            id: true,
            username: true,
            displayName: true,
            isActive: true,
            lastSeen: true,
            participations: {
              include: { room: { select: { id: true, name: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(agents.map((a) => redactAgentTokenRow(a)));
  } catch (err) {
    console.error("[agents] mine error:", err);
    res.status(500).json({ error: "Failed to list agents" });
  }
});

/**
 * GET /api/agents
 * List ALL BYOA agents with their room memberships (admin only).
 * Tokens are never returned.
 * Optional pagination via query: ?limit=12&page=1
 */
router.get("/", authenticate, requireAdmin, async (req, res) => {
  try {
    const DEFAULT_LIMIT = 12;
    const MAX_LIMIT = 100;
    const rawLimit = Number.parseInt(
      String(req.query.limit ?? DEFAULT_LIMIT),
      10,
    );
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, MAX_LIMIT))
      : DEFAULT_LIMIT;
    const rawPage = Number.parseInt(String(req.query.page ?? 1), 10);
    const page = Number.isFinite(rawPage) ? Math.max(1, rawPage) : 1;
    const skip = (page - 1) * limit;
    const where = {
      agentUser: {
        isDeleted: false, // Filter out soft-deleted agents
      },
    };
    const hasPaginationQuery =
      req.query.limit !== undefined || req.query.page !== undefined;

    const [totalCount, agents] = await Promise.all([
      prisma.agentToken.count({ where }),
      prisma.agentToken.findMany({
        where,
        include: {
          agentUser: {
            select: {
              id: true,
              username: true,
              displayName: true,
              isActive: true,
              lastSeen: true,
              participations: {
                include: { room: { select: { id: true, name: true } } },
              },
            },
          },
          createdBy: { select: { username: true, displayName: true } },
        },
        orderBy: { createdAt: "desc" },
        ...(hasPaginationQuery ? { skip, take: limit } : {}),
      }),
    ]);

    const redacted = agents.map((a) => redactAgentTokenRow(a));

    if (!hasPaginationQuery) {
      // Backward compatibility for legacy clients expecting an array payload.
      return res.json(redacted);
    }

    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const hasMore = page < totalPages;

    res.json({
      agents: redacted,
      items: redacted,
      totalCount,
      pageInfo: {
        page,
        limit,
        totalPages,
        hasMore,
        nextPage: hasMore ? page + 1 : null,
      },
    });
  } catch (err) {
    console.error("[agents] list error:", err);
    res.status(500).json({ error: "Failed to list agents" });
  }
});

/**
 * Who may read or change an agent's config: a system admin or the human who
 * created the agent token. Shared by both config handlers so a tightening
 * applies to both.
 */
function canManageAgentConfig(
  user: { id: string; isAdmin?: boolean } | undefined,
  agentToken: { createdById: string | null },
): boolean {
  return Boolean(user?.isAdmin) || user?.id === agentToken.createdById;
}

/**
 * GET /api/agents/:agentTokenId/config
 * Retrieve agent configuration (system admin or the agent's creator).
 */
router.get("/:agentTokenId/config", authenticate, async (req, res) => {
  const agentTokenId = String(req.params.agentTokenId || "").trim();
  if (!agentTokenId) {
    return res.status(400).json({ error: "agentTokenId is required" });
  }

  try {
    const agentToken = await prisma.agentToken.findUnique({
      where: { id: agentTokenId },
      select: {
        id: true,
        createdById: true,
        config: true,
      },
    });

    if (!agentToken) {
      return res.status(404).json({ error: "Agent not found" });
    }

    if (!canManageAgentConfig(req.user, agentToken)) {
      return res
        .status(403)
        .json({ error: "Only admin or creator can access agent config" });
    }

    return res.json({
      agentTokenId: agentToken.id,
      config: mergeAgentConfig(agentToken.config),
    });
  } catch (err) {
    console.error("[agents] config get error:", err);
    return res.status(500).json({ error: "Failed to load agent config" });
  }
});

/**
 * PATCH /api/agents/:agentTokenId/config
 * Update agent configuration (system admin or the agent's creator).
 */
router.patch("/:agentTokenId/config", authenticate, async (req, res) => {
  const agentTokenId = String(req.params.agentTokenId || "").trim();
  if (!agentTokenId) {
    return res.status(400).json({ error: "agentTokenId is required" });
  }

  const patch = req.body;
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return res.status(400).json({ error: "Config patch must be an object" });
  }

  try {
    const agentToken = await prisma.agentToken.findUnique({
      where: { id: agentTokenId },
      select: {
        id: true,
        createdById: true,
        config: true,
      },
    });

    if (!agentToken) {
      return res.status(404).json({ error: "Agent not found" });
    }

    if (!canManageAgentConfig(req.user, agentToken)) {
      return res
        .status(403)
        .json({ error: "Only admin or creator can update agent config" });
    }

    const mergedConfig = {
      ...mergeAgentConfig(agentToken.config),
      ...patch,
    };

    const maxMessagesPerMinute = Number(mergedConfig.maxMessagesPerMinute);
    if (
      !Number.isFinite(maxMessagesPerMinute) ||
      maxMessagesPerMinute < 1 ||
      maxMessagesPerMinute > 60
    ) {
      return res.status(400).json({
        error: "maxMessagesPerMinute must be between 1 and 60",
      });
    }

    const maxResponseLength = Number(mergedConfig.maxResponseLength);
    if (
      !Number.isFinite(maxResponseLength) ||
      maxResponseLength < 100 ||
      maxResponseLength > 10000
    ) {
      return res.status(400).json({
        error: "maxResponseLength must be between 100 and 10000",
      });
    }

    mergedConfig.maxMessagesPerMinute = Math.round(maxMessagesPerMinute);
    mergedConfig.maxResponseLength = Math.round(maxResponseLength);

    const updated = await prisma.agentToken.update({
      where: { id: agentTokenId },
      data: { config: mergedConfig as Prisma.InputJsonValue },
      select: { id: true, config: true },
    });

    return res.json({
      success: true,
      agentTokenId: updated.id,
      config: mergeAgentConfig(updated.config),
    });
  } catch (err) {
    console.error("[agents] config patch error:", err);
    return res.status(500).json({ error: "Failed to update agent config" });
  }
});

/**
 * PUT /api/agents/:id/rooms
 * Add or remove an agent from a room (admin only).
 * Body: { roomId, action: 'add' | 'remove' }
 */
router.put("/:id/rooms", authenticate, requireAdmin, async (req, res) => {
  const { roomId, action } = req.body;

  if (!roomId || !["add", "remove"].includes(action)) {
    return res
      .status(400)
      .json({ error: "roomId and action ('add' | 'remove') required" });
  }

  // The roomId goes straight into a where clause below, and Postgres refuses a
  // NUL in text (a JSON body can also carry a lone surrogate, which Prisma
  // cannot serialise), so it is refused here, before any query, with the same
  // 400 the message route gives instead of ending in a 500.
  if (typeof roomId === "string" && hasUnstorableCharacter(roomId)) {
    return res
      .status(400)
      .json({ error: "roomId must not contain characters Postgres cannot store" });
  }

  try {
    const agent = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
    });
    if (!agent) return res.status(404).json({ error: "Agent not found" });

    if (action === "add") {
      await prisma.roomParticipant.upsert({
        where: { userId_roomId: { userId: agent.userId, roomId } },
        create: { userId: agent.userId, roomId, role: "MEMBER" },
        update: {},
      });
      await syncLinkedProjectTeam(roomId, agent.userId);
    } else {
      await prisma.roomParticipant.deleteMany({
        where: { userId: agent.userId, roomId },
      });
    }

    res.json({ success: true });
  } catch (err) {
    console.error("[agents] room update error:", err);
    res.status(500).json({ error: "Failed to update agent rooms" });
  }
});

/**
 * PATCH /api/agents/:id
 * Update agent metadata (admin only).
 * Body: { webhookUrl?, isActive?, description? }
 */
router.patch("/:id", authenticate, requireAdmin, async (req, res) => {
  const { webhookUrl, isActive, description } = req.body;
  if (isActive !== undefined && typeof isActive !== "boolean") {
    return res.status(400).json({ error: "isActive must be a boolean" });
  }

  try {
    const existing = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        name: true,
        mentionKey: true,
        userId: true,
        isActive: true,
        status: true,
      },
    });
    if (!existing) return res.status(404).json({ error: "Agent not found" });

    // isActive only suspends or unsuspends an approved token. Re-enabling a
    // revoked, pending or rejected one goes through /:id/activate.
    if (isActive === true && existing.status !== "active") {
      return res.status(409).json({
        error: `Agent status is ${existing.status}; use PATCH /api/agents/:id/activate to re-enable it`,
      });
    }

    // The status check above read an earlier row. A revoke or reject between
    // that read and this write must not leave a non-active token enabled, so
    // an enabling request repeats the status condition in the write itself.
    // The token row is locked (FOR UPDATE) before the write, so the write
    // never overlaps another writer of that row; a suspend that arrives while
    // an enable is uncommitted waits for it and then suspends, so against a
    // concurrent suspend or enable the last writer wins. The isActive value
    // the lock returns is the one this write replaces, and the warning event
    // follows it, not the earlier read.
    const enabling = isActive === true ? { status: "active" } : {};
    let updated;
    let statusChanged = false;
    try {
      updated = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ isActive: boolean }[]>`
          SELECT "isActive" FROM agent_tokens WHERE id = ${req.params.id} FOR UPDATE`;
        statusChanged =
          typeof isActive === "boolean" &&
          locked.length === 1 &&
          locked[0].isActive !== isActive;
        return tx.agentToken.update({
          where: { id: req.params.id, ...enabling },
          data: {
            ...(webhookUrl !== undefined && { webhookUrl }),
            ...(isActive !== undefined && { isActive }),
            ...(isActive === false && {
              previousToken: null,
              previousTokenExpiresAt: null,
            }),
            ...(description !== undefined && { description }),
          },
        });
      });
    } catch (updateErr) {
      if ((updateErr as { code?: string } | null)?.code !== "P2025") {
        throw updateErr;
      }
      // No row matched: it was deleted, or its status changed after the read.
      const current = await prisma.agentToken.findUnique({
        where: { id: req.params.id },
        select: { status: true },
      });
      if (!current) return res.status(404).json({ error: "Agent not found" });
      if (current.status === "active") {
        return res.status(409).json({
          error: "Agent status changed during the request; retry",
        });
      }
      return res.status(409).json({
        error: `Agent status is ${current.status}; use PATCH /api/agents/:id/activate to re-enable it`,
      });
    }

    if (statusChanged) {
      const roomParticipations = await prisma.roomParticipant.findMany({
        where: { userId: existing.userId },
        select: { roomId: true },
      });
      const roomIds = Array.from(
        new Set(roomParticipations.map((p) => p.roomId)),
      );
      const io = req.app.get("io");
      if (io) {
        for (const roomId of roomIds) {
          io.to(roomId).emit("agent:warning", {
            type: updated.isActive ? "activated" : "suspended",
            roomId,
            mentionKey: existing.mentionKey,
            agentName: existing.name,
          });
        }
      }
    }

    res.json({
      success: true,
      agentId: updated.id,
      isActive: updated.isActive,
    });
  } catch (err) {
    console.error("[agents] patch error:", err);
    res.status(500).json({ error: "Failed to update agent" });
  }
});

/**
 * PATCH /api/agents/:id/visibility
 * Update agent visibility (creator only).
 * Body: { visibility: 'private' | 'public' | 'shared', sharedWith?: string[] }
 */
router.patch("/:id/visibility", authenticate, async (req, res) => {
  const { visibility, sharedWith } = req.body;
  const userId = req.user!.id;

  if (!["private", "public", "shared"].includes(visibility)) {
    return res
      .status(400)
      .json({ error: "visibility must be private, public, or shared" });
  }

  try {
    const agent = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
    });
    if (!agent) return res.status(404).json({ error: "Agent not found" });

    // Only creator or system admin can change visibility
    if (agent.createdById !== userId && !req.user?.isAdmin) {
      return res
        .status(403)
        .json({ error: "Only the agent creator can change visibility" });
    }

    const updated = await prisma.agentToken.update({
      where: { id: req.params.id },
      data: {
        visibility,
        sharedWith: visibility === "shared" ? sharedWith || [] : [],
      },
    });

    res.json({
      success: true,
      visibility: updated.visibility,
      sharedWith: updated.sharedWith,
    });
  } catch (err) {
    console.error("[agents] visibility error:", err);
    res.status(500).json({ error: "Failed to update visibility" });
  }
});

/**
 * PATCH /api/agents/:id/activate
 * Approve or reject a pending agent (admin only).
 * Body: { action: 'activate' | 'reject', trustLevel?: 'standard' | 'elevated' }
 * Activating an agent that is not active (pending, rejected or revoked) sets the
 * trust level to the admin's explicit `trustLevel`, else clamps a stored
 * non-standard level to 'standard'. Reject and an already active agent keep it.
 */
router.patch("/:id/activate", authenticate, requireAdmin, async (req, res) => {
  const { action, trustLevel: requestedTrust } = req.body;
  if (!["activate", "reject"].includes(action)) {
    return res
      .status(400)
      .json({ error: "action must be 'activate' or 'reject'" });
  }
  if (
    requestedTrust !== undefined &&
    requestedTrust !== "standard" &&
    requestedTrust !== "elevated"
  ) {
    return res
      .status(400)
      .json({ error: "trustLevel must be 'standard' or 'elevated'" });
  }

  try {
    const agent = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
    });
    if (!agent) return res.status(404).json({ error: "Agent not found" });

    const isActivating = action === "activate";
    // A creator may have asked for "elevated" at POST /. Approval does not
    // honour that: activating an agent that is not active yet sets the level
    // the admin names in the request, else "standard". Rejecting, or
    // activating an agent that is already active, leaves the level alone.
    const settingTrust = isActivating && agent.status !== "active";
    const resultingTrust = settingTrust
      ? (requestedTrust ?? "standard")
      : agent.trustLevel;
    const writeTrust = resultingTrust !== agent.trustLevel;
    // Delete and activate lock the user row first and the token row second.
    // The user write is conditional on isDeleted: false, so an activate that
    // meets a finished or concurrent delete matches nothing and writes
    // nothing; Postgres re-checks the condition after waiting for the lock.
    const applied = await prisma.$transaction(async (tx) => {
      // Sync the agent's User record: active <-> inactive mirrors the token status
      const user = await tx.user.updateMany({
        where: { id: agent.userId, isDeleted: false },
        data: { isActive: isActivating },
      });
      if (user.count === 0) return false;
      await tx.agentToken.update({
        where: { id: req.params.id },
        data: {
          status: isActivating ? "active" : "rejected",
          isActive: isActivating, ...(isActivating ? {} : { previousToken: null, previousTokenExpiresAt: null }),
          ...(writeTrust ? { trustLevel: resultingTrust } : {}),
        },
      });
      return true;
    });
    if (!applied) return res.status(404).json({ error: "Agent not found" });

    res.json({
      success: true,
      agentId: req.params.id,
      status: isActivating ? "active" : "rejected",
      trustLevel: resultingTrust,
    });
  } catch (err) {
    console.error("[agents] activate error:", err);
    res.status(500).json({ error: "Failed to update agent status" });
  }
});

/**
 * DELETE /api/agents/:id
 * Soft-delete an agent. Allowed for the creator of the agent or an admin.
 */
router.delete("/:id", authenticate, async (req, res) => {
  try {
    const agent = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
      include: {
        agentUser: {
          select: {
            isDeleted: true,
          },
        },
      },
    });
    if (!agent || agent.agentUser?.isDeleted) {
      return res.status(404).json({ error: "Agent not found" });
    }

    const canDelete =
      agent.createdById === req.user!.id || req.user?.isAdmin === true;
    if (!canDelete) {
      return res.status(403).json({
        error: "Only the agent creator or an admin can delete this agent",
      });
    }

    // Soft delete: mark user as deleted, deactivate agent token
    // Messages remain with senderId=null (foreign key set to null on delete)
    // Also remove from all room participants so deleted agents don't appear in UI
    // One transaction, user row first (the order /:id/activate uses), so the
    // two routes serialise on the user row. A second delete or a delete that
    // lost the race to another delete matches nothing and answers 404.
    const deleted = await prisma.$transaction(async (tx) => {
      const user = await tx.user.updateMany({
        where: { id: agent.userId, isDeleted: false },
        data: { isDeleted: true, isActive: false },
      });
      if (user.count === 0) return false;
      await tx.agentToken.update({
        where: { id: agent.id },
        data: { isActive: false, status: "revoked", previousToken: null, previousTokenExpiresAt: null },
      });
      await tx.roomParticipant.deleteMany({
        where: { userId: agent.userId },
      });
      return true;
    });
    if (!deleted) return res.status(404).json({ error: "Agent not found" });

    res.json({
      success: true,
      message: "Agent soft-deleted (messages preserved)",
    });
  } catch (err) {
    console.error("[agents] delete error:", err);
    res.status(500).json({ error: "Failed to delete agent" });
  }
});

/**
 * GET /api/agents/projects/:projectId/attachments
 * Programmatic project attachment listing for BYOA agents.
 *
 * Authentication: Bearer byoa_<token>
 */
router.get("/projects/:projectId/attachments", byoaAuth, async (req, res) => {
  const projectId = String(req.params.projectId || "").trim();
  if (!projectId) {
    return res.status(400).json({ error: "projectId is required" });
  }

  try {
    const agentToken = req.agentToken!;

    const projectAccess = await resolveProjectForAgent(
      projectId,
      agentToken.userId,
    );
    if (projectAccess.error) {
      return res
        .status(projectAccess.error.status)
        .json({ error: projectAccess.error.message });
    }

    const attachments = await prisma.projectAttachment.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      take: 200,
    });

    const items = attachments.map(mapAttachmentForApi);

    return res.json({
      projectId,
      count: items.length,
      attachments: items,
    });
  } catch (err) {
    console.error("[agents] project attachments error:", err);
    return res
      .status(500)
      .json({ error: "Failed to load project attachments" });
  }
});

/**
 * GET /api/agents/projects/:projectId/attachments/:attachmentId/content
 * Read project attachment content for agents (text extraction + optional base64).
 */
router.get(
  "/projects/:projectId/attachments/:attachmentId/content",
  byoaAuth,
  async (req, res) => {
    const projectId = String(req.params.projectId || "").trim();
    const attachmentId = String(req.params.attachmentId || "").trim();
    if (!projectId || !attachmentId) {
      return res
        .status(400)
        .json({ error: "projectId and attachmentId are required" });
    }

    // A path segment reaches a where clause; Postgres cannot store a NUL.
    if (
      hasUnstorableCharacter(projectId) ||
      hasUnstorableCharacter(attachmentId)
    ) {
      return res
        .status(400)
        .json({ error: "Path parameters must not contain characters Postgres cannot store" });
    }

    try {
      const agentToken = req.agentToken!;

      const projectAccess = await resolveProjectForAgent(
        projectId,
        agentToken.userId,
      );
      if (projectAccess.error) {
        return res
          .status(projectAccess.error.status)
          .json({ error: projectAccess.error.message });
      }

      const attachment = await prisma.projectAttachment.findUnique({
        where: { id: attachmentId },
      });
      if (!attachment || attachment.projectId !== projectId) {
        return res.status(404).json({ error: "Attachment not found" });
      }

      const includeBase64 = parseIncludeBase64Flag(req.query.includeBase64);
      const contentResult = await readAttachmentContent(
        attachment.url,
        attachment.mimeType,
        {
          includeBase64,
          textByteLimit: req.query.textByteLimit,
          base64ByteLimit: req.query.base64ByteLimit,
        },
      );

      logAuditEvent({
        agentId: agentToken.userId,
        action: "attachment.read",
        resourceType: "attachment",
        resourceId: attachmentId,
        projectId,
        details: {
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          status: contentResult.status,
        },
      });

      return res.json({
        projectId,
        attachment: {
          ...mapAttachmentForApi(attachment),
          scope: "project",
        },
        processing: {
          status: contentResult.status,
          parser: contentResult.parser,
          note: contentResult.note,
          supportedMimeTypes: contentResult.supportedMimeTypes,
        },
        content: {
          text: contentResult.text,
          excerpt: contentResult.excerpt,
          truncated: contentResult.truncated,
          bytesRead: contentResult.bytesRead,
          fileSize: contentResult.fileSize,
          base64: contentResult.base64,
          base64Included: contentResult.base64Included,
          base64Truncated: contentResult.base64Truncated,
        },
      });
    } catch (err) {
      console.error("[agents] project attachment content error:", err);
      return res
        .status(500)
        .json({ error: "Failed to read attachment content" });
    }
  },
);

/**
 * GET /api/agents/projects/:projectId/tasks/:taskId/attachments/:attachmentId/content
 * Read task attachment content for agents.
 */
router.get(
  "/projects/:projectId/tasks/:taskId/attachments/:attachmentId/content",
  byoaAuth,
  async (req, res) => {
    const projectId = String(req.params.projectId || "").trim();
    const taskId = String(req.params.taskId || "").trim();
    const attachmentId = String(req.params.attachmentId || "").trim();
    if (!projectId || !taskId || !attachmentId) {
      return res
        .status(400)
        .json({ error: "projectId, taskId and attachmentId are required" });
    }

    // A path segment reaches a where clause; Postgres cannot store a NUL.
    if (
      hasUnstorableCharacter(projectId) ||
      hasUnstorableCharacter(taskId) ||
      hasUnstorableCharacter(attachmentId)
    ) {
      return res
        .status(400)
        .json({ error: "Path parameters must not contain characters Postgres cannot store" });
    }

    try {
      const agentToken = req.agentToken!;

      const projectAccess = await resolveProjectForAgent(
        projectId,
        agentToken.userId,
      );
      if (projectAccess.error) {
        return res
          .status(projectAccess.error.status)
          .json({ error: projectAccess.error.message });
      }

      const attachment = await prisma.taskAttachment.findUnique({
        where: { id: attachmentId },
        include: {
          task: {
            select: { id: true, projectId: true },
          },
        },
      });
      if (!attachment) {
        return res.status(404).json({ error: "Attachment not found" });
      }
      if (
        attachment.taskId !== taskId ||
        attachment.task?.projectId !== projectId
      ) {
        return res
          .status(404)
          .json({ error: "Attachment not found in this task/project scope" });
      }

      const includeBase64 = parseIncludeBase64Flag(req.query.includeBase64);
      const contentResult = await readAttachmentContent(
        attachment.url,
        attachment.mimeType,
        {
          includeBase64,
          textByteLimit: req.query.textByteLimit,
          base64ByteLimit: req.query.base64ByteLimit,
        },
      );

      logAuditEvent({
        agentId: agentToken.userId,
        action: "attachment.read",
        resourceType: "attachment",
        resourceId: attachmentId,
        projectId,
        details: {
          taskId,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          status: contentResult.status,
        },
      });

      return res.json({
        projectId,
        taskId,
        attachment: {
          ...mapAttachmentForApi(attachment),
          scope: "task",
        },
        processing: {
          status: contentResult.status,
          parser: contentResult.parser,
          note: contentResult.note,
          supportedMimeTypes: contentResult.supportedMimeTypes,
        },
        content: {
          text: contentResult.text,
          excerpt: contentResult.excerpt,
          truncated: contentResult.truncated,
          bytesRead: contentResult.bytesRead,
          fileSize: contentResult.fileSize,
          base64: contentResult.base64,
          base64Included: contentResult.base64Included,
          base64Truncated: contentResult.base64Truncated,
        },
      });
    } catch (err) {
      console.error("[agents] task attachment content error:", err);
      return res
        .status(500)
        .json({ error: "Failed to read attachment content" });
    }
  },
);

/**
 * GET /api/agents/rooms/:roomId/messages/:messageId/attachments/:attachmentId/content
 * Read chat attachment content for agents.
 */
router.get(
  "/rooms/:roomId/messages/:messageId/attachments/:attachmentId/content",
  byoaAuth,
  async (req, res) => {
    const roomId = String(req.params.roomId || "").trim();
    const messageId = String(req.params.messageId || "").trim();
    const attachmentId = String(req.params.attachmentId || "").trim();
    if (!roomId || !messageId || !attachmentId) {
      return res
        .status(400)
        .json({ error: "roomId, messageId and attachmentId are required" });
    }

    // A path segment reaches a where clause; Postgres cannot store a NUL.
    if (
      hasUnstorableCharacter(roomId) ||
      hasUnstorableCharacter(messageId) ||
      hasUnstorableCharacter(attachmentId)
    ) {
      return res
        .status(400)
        .json({ error: "Path parameters must not contain characters Postgres cannot store" });
    }

    try {
      const agentToken = req.agentToken!;

      const roomMembership = await prisma.roomParticipant.findUnique({
        where: { userId_roomId: { userId: agentToken.userId, roomId } },
        select: { userId: true },
      });
      if (!roomMembership) {
        return res
          .status(403)
          .json({ error: "Agent has no access to this room" });
      }

      const attachment = await prisma.messageAttachment.findUnique({
        where: { id: attachmentId },
        include: {
          message: {
            select: { id: true, roomId: true },
          },
        },
      });
      if (!attachment) {
        return res.status(404).json({ error: "Attachment not found" });
      }
      if (
        attachment.messageId !== messageId ||
        attachment.message?.roomId !== roomId
      ) {
        return res
          .status(404)
          .json({ error: "Attachment not found in this message/room scope" });
      }

      const includeBase64 = parseIncludeBase64Flag(req.query.includeBase64);
      const contentResult = await readAttachmentContent(
        attachment.url,
        attachment.mimeType,
        {
          includeBase64,
          textByteLimit: req.query.textByteLimit,
          base64ByteLimit: req.query.base64ByteLimit,
        },
      );

      return res.json({
        roomId,
        messageId,
        attachment: {
          ...mapAttachmentForApi(attachment),
          scope: "message",
        },
        processing: {
          status: contentResult.status,
          parser: contentResult.parser,
          note: contentResult.note,
          supportedMimeTypes: contentResult.supportedMimeTypes,
        },
        content: {
          text: contentResult.text,
          excerpt: contentResult.excerpt,
          truncated: contentResult.truncated,
          bytesRead: contentResult.bytesRead,
          fileSize: contentResult.fileSize,
          base64: contentResult.base64,
          base64Included: contentResult.base64Included,
          base64Truncated: contentResult.base64Truncated,
        },
      });
    } catch (err) {
      console.error("[agents] message attachment content error:", err);
      return res
        .status(500)
        .json({ error: "Failed to read attachment content" });
    }
  },
);

router.get("/tasks/:taskId/context", byoaAuth, async (req, res) => {
  const taskId = String(req.params.taskId || "").trim();
  if (!taskId) {
    return res.status(400).json({ error: "taskId is required" });
  }

  try {
    const agentToken = req.agentToken!;

    const task = await prisma.task.findUnique({
      where: { id: taskId },
      include: { project: true },
    });
    if (!task) {
      return res.status(404).json({ error: "Task not found" });
    }

    let hasAccess = task.assignedTo === agentToken.userId;
    if (!hasAccess && task.project?.roomId) {
      const roomMembership = await prisma.roomParticipant.findUnique({
        where: {
          userId_roomId: {
            userId: agentToken.userId,
            roomId: task.project.roomId,
          },
        },
        select: { userId: true },
      });
      hasAccess = Boolean(roomMembership);
    }
    if (!hasAccess) {
      return res
        .status(403)
        .json({ error: "Agent has no access to this task context" });
    }

    const [projectAttachments, taskAttachments] = await Promise.all([
      prisma.projectAttachment.findMany({
        where: { projectId: task.projectId },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
      prisma.taskAttachment.findMany({
        where: { taskId: task.id },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
    ]);

    const attachments = await Promise.all(
      [...taskAttachments, ...projectAttachments].map(
        async (attachment) => {
          const parsed = await readAttachmentContent(
            attachment.url,
            attachment.mimeType,
            {},
          );
          const mapped = mapAttachmentForApi(attachment);
          return {
            id: attachment.id,
            filename: attachment.filename,
            mimeType: attachment.mimeType || null,
            sizeBytes: Number(attachment.size || 0),
            content: parsed.status === "ready" ? parsed.text : null,
            downloadUrl: mapped.fileApiUrl,
            parseError:
              parsed.status === "ready"
                ? null
                : String(
                    parsed.note ||
                      `Attachment parsing status: ${parsed.status}`,
                  ),
          };
        },
      ),
    );

    const preferredMemoryIds = normalizeMemoryIdList(task.usedMemoryIds);
    const rankedMemory = await queryAgentMemory({
      projectIds: [task.projectId],
      preferredMemoryIds,
      includeStale: false,
      topK: 20,
    });

    const rankedMemoryIds = rankedMemory.map((entry) => entry.id);
    const rankedScoreById = new Map<string, number>(
      rankedMemory.map((entry) => [entry.id, Number(entry.score || 0)]),
    );
    const memoryRows =
      rankedMemoryIds.length > 0
        ? await prisma.agentMemoryEntry.findMany({
            where: { id: { in: rankedMemoryIds } },
            select: {
              id: true,
              title: true,
              payload: true,
              scope: true,
              isPinned: true,
              tags: true,
              memoryType: true,
            },
          })
        : [];
    const memoryById = new Map(
      memoryRows.map((row) => [row.id, row] as [string, typeof row]),
    );

    const memoriesWithMeta = rankedMemoryIds
      .map((memoryId: string) => {
        const row = memoryById.get(memoryId);
        if (!row) return null;
        const payload = asJsonObject(row.payload);
        return {
          id: row.id,
          title: String(row.title || "").trim(),
          content: String(payload["note"] || "").trim(),
          scope: String(row.scope || ""),
          pinned: Boolean(row.isPinned),
          tags: Array.isArray(row.tags) ? row.tags : [],
          memoryType: String(row.memoryType || ""),
          score: rankedScoreById.get(row.id) || 0,
        };
      })
      .filter(Boolean) as Array<{
      id: string;
      title: string;
      content: string;
      scope: string;
      pinned: boolean;
      tags: string[];
      memoryType: string;
      score: number;
    }>;

    memoriesWithMeta.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.score - a.score;
    });

    const workflowMemory = memoriesWithMeta.find((memory) => {
      const tags = memory.tags.map((tag) => String(tag).toLowerCase());
      return (
        tags.includes("workflow") ||
        memory.memoryType.toLowerCase() === "workflow"
      );
    });

    return res.json({
      task: {
        id: task.id,
        title: task.title,
        description: task.description,
        priority: task.priority,
        status: task.status,
        assignedTo: task.assignedTo,
        createdBy: task.createdBy,
        createdAt: task.createdAt,
        usedMemoryIds: preferredMemoryIds,
      },
      project: {
        id: task.project.id,
        name: task.project.name,
        description: task.project.description,
      },
      attachments,
      memories: memoriesWithMeta.map(
        ({ memoryType: _memoryType, score: _score, ...memory }) => memory,
      ),
      actions: [
        ...buildActionsForTask(
          task.id,
          task.projectId,
          task.project?.roomId || null,
        ),
        // A room member who is not the assignee must not make the server
        // resolve the task creator's integration token.
        ...(task.assignedTo === agentToken.userId
          ? await buildConnectorActions(task.createdBy, task.id)
          : []),
      ],
      constraints: {
        maxMessageLength: 4000,
        workflow: workflowMemory?.content || "",
      },
    });
  } catch (err) {
    console.error("[agents] task context error:", err);
    return res
      .status(500)
      .json({ error: "Failed to load task runtime context" });
  }
});

/**
 * GET /api/agents/me/context
 * Self-context endpoint for BYOA agents. Returns scoped projects, assigned tasks,
 * room context and ranked memory entries.
 */
router.get("/me/context", byoaAuth, async (req, res) => {
  const projectId = String(req.query.projectId || "").trim();
  const taskId = String(req.query.taskId || "").trim();
  const includeMessages =
    String(req.query.includeMessages || "").toLowerCase() === "true";
  const memoryTopK = parseMemoryTopK(req.query.memoryTopK, 20);

  try {
    const agentToken = req.agentToken!;

    const projectScope = await loadAgentProjectScope(agentToken.userId);
    if (projectId && !projectScope.has(projectId)) {
      return res
        .status(403)
        .json({ error: "Agent has no access to this project scope" });
    }

    let taskFocus: {
      id: string;
      title: string;
      projectId: string;
      usedMemoryIds: string[];
      project?: { id: string; name: string; roomId: string | null } | null;
    } | null = null;
    if (taskId) {
      taskFocus = await prisma.task.findFirst({
        where: { id: taskId, assignedTo: agentToken.userId },
        include: {
          project: { select: { id: true, name: true, roomId: true } },
        },
      });
      if (!taskFocus) {
        return res
          .status(404)
          .json({ error: "Task not found or not assigned to this agent" });
      }
      if (!projectScope.has(taskFocus.projectId)) {
        return res
          .status(403)
          .json({ error: "Agent has no access to task project scope" });
      }
      if (projectId && projectId !== taskFocus.projectId) {
        return res
          .status(400)
          .json({ error: "taskId does not belong to the requested projectId" });
      }
    }

    const scopedProjectIds = projectId
      ? [projectId]
      : taskFocus?.projectId
        ? [taskFocus.projectId]
        : Array.from(projectScope.keys());

    const tasks = await prisma.task.findMany({
      where: {
        assignedTo: agentToken.userId,
        status: { not: "done" },
        ...(scopedProjectIds.length > 0
          ? { projectId: { in: scopedProjectIds } }
          : {}),
      },
      include: {
        project: { select: { id: true, name: true, roomId: true } },
      },
      orderBy: { updatedAt: "desc" },
      take: 40,
    });

    const preferredMemoryIds = taskFocus
      ? normalizeMemoryIdList(taskFocus.usedMemoryIds)
      : normalizeMemoryIdList(
          tasks.flatMap((task) =>
            Array.isArray(task.usedMemoryIds) ? task.usedMemoryIds : [],
          ),
        );

    const memory = await queryAgentMemory({
      projectIds: scopedProjectIds,
      topK: memoryTopK,
      includeStale: false,
      preferredMemoryIds,
    });

    const roomParticipations = await prisma.roomParticipant.findMany({
      where: { userId: agentToken.userId },
      include: {
        room: {
          select: { id: true, name: true },
        },
      },
      take: 200,
    });

    const roomIds = roomParticipations.map((entry) => entry.room.id);
    const recentByRoom = new Map<string, Array<{ id: string; sender: string; senderType: string; content: string; timestamp: Date }>>();
    if (includeMessages && roomIds.length > 0) {
      const recentSets = await Promise.all(
        roomIds.slice(0, 30).map((id) =>
          prisma.message.findMany({
            where: { roomId: id, isDeleted: false },
            orderBy: { createdAt: "desc" },
            take: 8,
            include: {
              sender: { select: { username: true, userType: true } },
            },
          }),
        ),
      );
      roomIds.slice(0, 30).forEach((id, index) => {
        const messages = recentSets[index] || [];
        recentByRoom.set(
          id,
          messages.reverse().map((msg) => ({
            id: msg.id,
            sender: msg.sender?.username || "unknown",
            senderType: msg.sender?.userType || "unknown",
            content: msg.content,
            timestamp: msg.createdAt,
          })),
        );
      });
    }

    const scopedProjects = scopedProjectIds
      .map((id) => projectScope.get(id))
      .filter(Boolean) as Array<{
      id: string;
      name: string;
      roomId: string | null;
    }>;
    const projectByRoom = new Map<string, { id: string; name: string }>();
    for (const p of scopedProjects) {
      if (p.roomId) projectByRoom.set(p.roomId, { id: p.id, name: p.name });
    }

    logAuditEvent({
      agentId: agentToken.userId,
      action: "context.fetch",
      resourceType: "context",
      details: { projectCount: scopedProjects.length, taskCount: tasks.length },
    });

    return res.json({
      agent: {
        id: agentToken.id,
        userId: agentToken.userId,
        mentionKey: agentToken.mentionKey,
        name: agentToken.name,
      },
      projects: scopedProjects,
      taskFocus: taskFocus
        ? {
            id: taskFocus.id,
            title: taskFocus.title,
            projectId: taskFocus.projectId,
            usedMemoryIds: normalizeMemoryIdList(taskFocus.usedMemoryIds),
          }
        : null,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority || "medium",
        project: task.project
          ? { id: task.project.id, name: task.project.name }
          : null,
        usedMemoryIds: normalizeMemoryIdList(task.usedMemoryIds),
        updatedAt: task.updatedAt,
      })),
      memory: memory.map((item) => {
        const { score: _score, reasons: _reasons, ...rest } = item;
        return rest;
      }),
      roomContext: {
        count: roomParticipations.length,
        rooms: roomParticipations.map((entry) => ({
          id: entry.room.id,
          name: entry.room.name,
          linkedProject: projectByRoom.get(entry.room.id) || null,
          recentMessages: recentByRoom.get(entry.room.id) || [],
        })),
      },
    });
  } catch (err) {
    console.error("[agents] me/context error:", err);
    return res.status(500).json({ error: "Failed to load agent self-context" });
  }
});

/**
 * POST /api/agents/me/memory/query
 * Query agent-accessible memory entries with task/project scoped ranking.
 */
router.post("/me/memory/query", byoaAuth, async (req, res) => {
  const projectId = String(req.body?.projectId || "").trim();
  const taskId = String(req.body?.taskId || "").trim();
  const q = String(req.body?.q || "")
    .trim()
    .slice(0, 200);
  const tags = parseStringList(req.body?.tags, 12);
  const memoryTypes = parseStringList(req.body?.memoryTypes, 20);
  const includeStale = Boolean(req.body?.includeStale);
  const topK = parseMemoryTopK(req.body?.topK, 20);

  try {
    const agentToken = req.agentToken!;

    const projectScope = await loadAgentProjectScope(agentToken.userId);
    if (projectId && !projectScope.has(projectId)) {
      return res
        .status(403)
        .json({ error: "Agent has no access to this project scope" });
    }

    let taskFocus: { id: string; projectId: string; usedMemoryIds: string[] } | null = null;
    if (taskId) {
      taskFocus = await prisma.task.findFirst({
        where: { id: taskId, assignedTo: agentToken.userId },
        select: { id: true, projectId: true, usedMemoryIds: true },
      });
      if (!taskFocus) {
        return res
          .status(404)
          .json({ error: "Task not found or not assigned to this agent" });
      }
      if (!projectScope.has(taskFocus.projectId)) {
        return res
          .status(403)
          .json({ error: "Agent has no access to task project scope" });
      }
      if (projectId && projectId !== taskFocus.projectId) {
        return res
          .status(400)
          .json({ error: "taskId does not belong to the requested projectId" });
      }
    }

    const scopedProjectIds = projectId
      ? [projectId]
      : taskFocus?.projectId
        ? [taskFocus.projectId]
        : Array.from(projectScope.keys());

    const items = await queryAgentMemory({
      projectIds: scopedProjectIds,
      q,
      tags,
      memoryTypes,
      includeStale,
      topK,
      preferredMemoryIds: taskFocus ? taskFocus.usedMemoryIds : [],
    });

    logAuditEvent({
      agentId: agentToken.userId,
      action: "memory.read",
      resourceType: "memory",
      projectId: scopedProjectIds[0] ?? null,
      details: { count: items.length, scope: "project+global" },
    });

    return res.json({
      count: items.length,
      items,
      scope: {
        projectIds: scopedProjectIds,
        taskId: taskFocus?.id || null,
      },
    });
  } catch (err) {
    console.error("[agents] me/memory/query error:", err);
    return res.status(500).json({ error: "Failed to query agent memory" });
  }
});

/**
 * POST /api/agents/me/memory/resolve
 * Resolve a set of memory IDs in the caller's authorized scope.
 */
router.post("/me/memory/resolve", byoaAuth, async (req, res) => {
  const ids = normalizeMemoryIdList(req.body?.ids);
  const projectId = String(req.body?.projectId || "").trim();
  if (ids.length === 0) {
    return res
      .status(400)
      .json({ error: "ids must contain at least one memory ID" });
  }

  try {
    const agentToken = req.agentToken!;

    const projectScope = await loadAgentProjectScope(agentToken.userId);
    if (projectId && !projectScope.has(projectId)) {
      return res
        .status(403)
        .json({ error: "Agent has no access to this project scope" });
    }

    const scopedProjectIds = projectId
      ? [projectId]
      : Array.from(projectScope.keys());
    const scopeFilter =
      scopedProjectIds.length > 0
        ? {
            OR: [
              { scope: "GLOBAL" },
              { scope: "PROJECT", projectId: { in: scopedProjectIds } },
            ],
          }
        : { scope: "GLOBAL" };

    const now = new Date();
    const rows = await prisma.agentMemoryEntry.findMany({
      where: {
        AND: [{ id: { in: ids } }, { archivedAt: null }, scopeFilter],
      },
      select: {
        id: true,
        scope: true,
        projectId: true,
        memoryType: true,
        title: true,
        tags: true,
        payload: true,
        confidence: true,
        pluginId: true,
        moduleKey: true,
        expiresAt: true,
        updatedAt: true,
        createdAt: true,
      },
    });

    const byId = new Map(rows.map((row) => [row.id, row] as [string, typeof row]));
    const items = ids
      .map((id) => byId.get(id))
      .filter((e): e is NonNullable<typeof e> => e !== undefined)
      .map((entry) => {
        const freshness = deriveMemoryFreshness(
          entry.payload,
          entry.expiresAt,
          now,
        );
        return {
          id: entry.id,
          scope: entry.scope,
          projectId: entry.projectId || null,
          memoryType: entry.memoryType,
          title: entry.title || "",
          tags: Array.isArray(entry.tags) ? entry.tags : [],
          summary: summarizeMemoryPayload(entry.payload),
          confidence: Number(entry.confidence || 0),
          pluginId: entry.pluginId,
          moduleKey: entry.moduleKey || null,
          freshnessStatus: freshness.status,
          freshnessWarning: freshness.warning,
          validUntil: freshness.validUntil,
          updatedAt: entry.updatedAt,
          createdAt: entry.createdAt,
        };
      });

    const foundIds = new Set(items.map((item) => item.id));
    const missingIds = ids.filter((id) => !foundIds.has(id));

    return res.json({
      count: items.length,
      items,
      missingIds,
    });
  } catch (err) {
    console.error("[agents] me/memory/resolve error:", err);
    return res.status(500).json({ error: "Failed to resolve memory IDs" });
  }
});

// ─── Agent: Send Message ─────────────────────────────────────────────────────

const CONTROL_STRINGS = ["NO_REPLY", "HEARTBEAT_OK"];
const DEDUP_WINDOW_MS = 5_000;
const DEDUP_SIMILARITY_THRESHOLD = 0.8;
const AGENT_RATE_LIMIT_WINDOW_MS = 60_000;
import { createExpiringMap } from "../lib/expiringMap"; // here, so that line numbers cited elsewhere stay
const recentAgentMessages = createExpiringMap<{ content: string; timestamp: number }>(
  DEDUP_WINDOW_MS, (entry) => entry.timestamp,
);
// Like the map above, this one is swept: entries past their window do not pile up.
const agentMessageCounts = createExpiringMap<{ count: number; windowStart: number }>(
  AGENT_RATE_LIMIT_WINDOW_MS, (entry) => entry.windowStart,
);

function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/\s+/).filter(Boolean));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

router.get("/audit", byoaAuth, async (req, res) => {
  const projectId = String(req.query.projectId || "").trim();
  const action = String(req.query.action || "").trim();

  const rawLimit = Number.parseInt(String(req.query.limit ?? 50), 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(rawLimit, 200))
    : 50;
  const rawOffset = Number.parseInt(String(req.query.offset ?? 0), 10);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

  try {
    const agentToken = req.agentToken!;

    const where = {
      agentId: agentToken.userId,
      ...(projectId ? { projectId } : {}),
      ...(action ? { action } : {}),
    };

    const [items, totalCount] = await Promise.all([
      prisma.agentAuditLog.findMany({
        where,
        orderBy: { timestamp: "desc" },
        skip: offset,
        take: limit,
        select: {
          timestamp: true,
          action: true,
          resourceType: true,
          resourceId: true,
          projectId: true,
          success: true,
          details: true,
          durationMs: true,
        },
      }),
      prisma.agentAuditLog.count({ where }),
    ]);

    return res.json({ items, totalCount });
  } catch (err) {
    console.error("[agents] audit list error:", err);
    return res.status(500).json({ error: "Failed to load audit logs" });
  }
});

/**
 * POST /api/agents/message
 * External agent posts a message to a room.
 *
 * Authentication: Bearer <agentToken>  (NOT a JWT — it's the raw BYOA token)
 * Body: { roomId, content, threadId? }
 *   threadId, when present, must be a non-empty string naming a thread of
 *   roomId; the message is then stored as a reply in that thread. Omitted or
 *   null posts a top-level room message.
 *
 * Errors: 401 bad token; 403 not a participant; 400 missing roomId/content,
 * unstorable char, bad threadId; 422 content starts with NO_REPLY or
 * HEARTBEAT_OK ({ error, filtered }); 429 over maxMessagesPerMinute (1-60,
 * default 5) per 60 s ({ error, limit, retryAfterMs }) or a near-duplicate
 * (Jaccard >= 0.8) of this agent's last message to this room within 5 s
 * ({ error, similarity })
 */
router.post("/message", byoaAuth, async (req, res) => {
  try {
    const agentToken = req.agentToken!;
    const agentConfig = mergeAgentConfig(agentToken.config);
    const maxPerMinute = Number(agentConfig.maxMessagesPerMinute) || 5;
    const rateLimitKey = agentToken.id;
    const nowMs = Date.now();
    const currentWindow = agentMessageCounts.get(rateLimitKey);
    if (
      !currentWindow ||
      nowMs - currentWindow.windowStart >= AGENT_RATE_LIMIT_WINDOW_MS
    ) {
      agentMessageCounts.set(rateLimitKey, { count: 0, windowStart: nowMs });
    }

    const nextWindow = agentMessageCounts.get(rateLimitKey)!;
    if (nextWindow.count >= maxPerMinute) {
      const retryAfterMs = Math.max(
        0,
        nextWindow.windowStart + AGENT_RATE_LIMIT_WINDOW_MS - nowMs,
      );
      return res.status(429).json({
        error: "Rate limit exceeded",
        limit: maxPerMinute,
        retryAfterMs,
      });
    }
    nextWindow.count += 1;

    const { roomId, content, threadId } = req.body;
    if (!roomId || typeof content !== "string" || content.trim() === "") {
      return res
        .status(400)
        .json({ error: "roomId and non-empty content are required" });
    }
    // Same content bound as the socket and batch paths (messageSchemas.create), on the raw content, before any query or the dedup map.
    const contentError = validateMessageContent(content);
    if (contentError) return res.status(400).json({ error: contentError });

    const trimmedContent = content.trim();

    // Postgres refuses a NUL in text and Prisma cannot serialise a lone
    // surrogate (a JSON body can carry either), so both are refused here,
    // before the first query, instead of ending in a 500.
    if (
      hasUnstorableCharacter(trimmedContent) ||
      (typeof roomId === "string" && hasUnstorableCharacter(roomId))
    ) {
      return res
        .status(400)
        .json({ error: "roomId and content must not contain characters Postgres cannot store" });
    }

    // threadId is optional: absent or null means a top-level room message.
    // Anything else must be a non-empty string. Whether it names a thread of
    // this room is checked below, after the participation gate.
    if (
      threadId !== undefined &&
      threadId !== null &&
      (typeof threadId !== "string" ||
        threadId.trim() === "" ||
        hasUnstorableCharacter(threadId))
    ) {
      return res
        .status(400)
        .json({ error: "threadId must be a non-empty string when present" });
    }
    const requestedThreadId: string | null =
      typeof threadId === "string" ? threadId.trim() : null;

    if (
      CONTROL_STRINGS.some(
        (cs) => trimmedContent === cs || trimmedContent.startsWith(cs),
      )
    ) {
      return res.status(422).json({
        error: "Message contains control string and must not be posted to chat",
        filtered: true,
      });
    }

    const dedupKey = `${agentToken.userId}:${roomId}`;
    const now = Date.now();
    const recent = recentAgentMessages.get(dedupKey);
    if (recent && now - recent.timestamp < DEDUP_WINDOW_MS) {
      const similarity = jaccardSimilarity(
        tokenize(recent.content),
        tokenize(trimmedContent),
      );
      if (similarity >= DEDUP_SIMILARITY_THRESHOLD) {
        return res.status(429).json({
          error: "Duplicate message detected within 5 seconds",
          similarity: Number(similarity.toFixed(2)),
        });
      }
    }

    // Verify agent is a participant in this room
    const participation = await prisma.roomParticipant.findUnique({
      where: { userId_roomId: { userId: agentToken.userId, roomId } },
    });
    if (!participation) {
      return res
        .status(403)
        .json({ error: "Agent is not a participant in this room" });
    }

    const linkedProjectStatus = await getLinkedProjectStatus(prisma, roomId);
    if (isRoomWriteBlocked(linkedProjectStatus)) {
      return res.status(403).json({
        error: "Messages are disabled because the linked project is closed.",
      });
    }

    // A thread reply must name a thread of this room. Checked after the
    // participation gate, so a non-member cannot probe thread ids, and before
    // the write, so the Message.threadId foreign key never fails on insert.
    if (requestedThreadId !== null) {
      const thread = await prisma.thread.findUnique({
        where: { id: requestedThreadId },
        select: { id: true, roomId: true },
      });
      if (!thread || thread.roomId !== roomId) {
        return res
          .status(400)
          .json({ error: "threadId must name a thread in roomId" });
      }
    }

    // Create the message. A thread reply bumps the thread's counters in the
    // same transaction as the insert, so messageCount and lastActivity cannot
    // drift from the stored replies.
    const createMessage = (db: Prisma.TransactionClient) =>
      db.message.create({
        data: {
          content: trimmedContent,
          senderId: agentToken.userId,
          roomId,
          ...(requestedThreadId !== null
            ? { threadId: requestedThreadId }
            : {}),
          messageType: "AI_RESPONSE",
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
            include: {
              user: { select: { username: true, displayName: true } },
            },
          },
        },
      });
    const message =
      requestedThreadId === null
        ? await createMessage(prisma)
        : await prisma.$transaction(async (tx) => {
            const created = await createMessage(tx);
            await tx.thread.update({
              where: { id: requestedThreadId },
              data: {
                messageCount: { increment: 1 },
                lastActivity: new Date(),
              },
            });
            return created;
          });

    // Only a stored message seeds the near-duplicate check: a send refused
    // above (bad thread id, not a participant, project closed) must not make
    // the corrected retry of the same text a "duplicate" for five seconds.
    recentAgentMessages.set(dedupKey, {
      content: trimmedContent,
      timestamp: now,
    });

    logAuditEvent({
      agentId: agentToken.userId,
      action: "message.send",
      resourceType: "message",
      resourceId: message.id,
      roomId,
      details: {
        contentLength: trimmedContent.length,
        ...(requestedThreadId !== null ? { threadId: requestedThreadId } : {}),
      },
    });

    // Update agent's lastUsedAt + room activity
    await Promise.all([
      prisma.agentToken.update({
        where: { id: agentToken.id },
        data: { lastUsedAt: new Date() },
      }),
      prisma.room.update({
        where: { id: roomId },
        data: { lastActivity: new Date(), messageCount: { increment: 1 } },
      }),
    ]);

    // Broadcast to room via Socket.IO
    const io = req.app.get("io");
    if (io) {
      io.to(roomId).emit("message:new", message);
    }
    await pluginManager.emit("message.created", {
      messageId: message.id,
      roomId,
      senderId: agentToken.userId,
      source: "agent",
      messageType: message.messageType,
    });

    // Create inbox items for @mentions
    await createMentionInboxItems({
      roomId,
      actorId: agentToken.userId,
      content: trimmedContent,
      messageId: message.id,
      io,
    }).catch((err) =>
      console.warn("[agents] mention inbox error:", err.message),
    );

    res.status(201).json({
      success: true,
      messageId: message.id,
      threadId: message.threadId ?? null,
    });
  } catch (err) {
    console.error("[agents] message error:", err);
    res.status(500).json({ error: "Failed to send message" });
  }
});


router.get("/:agentTokenId/permissions", authenticate, async (req, res) => {
  const agentTokenId = String(req.params.agentTokenId || "").trim();
  if (!agentTokenId)
    return res.status(400).json({ error: "agentTokenId is required" });

  try {
    const agentToken = await prisma.agentToken.findUnique({
      where: { id: agentTokenId },
      select: { id: true, userId: true, createdById: true },
    });
    if (!agentToken) return res.status(404).json({ error: "Agent not found" });

    const canManage =
      Boolean(req.user?.isAdmin) || req.user?.id === agentToken.createdById;
    if (!canManage) return res.status(403).json({ error: "Not authorized" });

    const permissions = await prisma.connectorPermission.findMany({
      where: { userId: agentToken.userId },
      select: {
        id: true,
        connectorId: true,
        allowedActions: true,
        grantedBy: true,
        createdAt: true,
      },
    });

    return res.json({ items: permissions });
  } catch (err) {
    console.error("[agents] permissions get error:", err);
    return res.status(500).json({ error: "Failed to load permissions" });
  }
});

router.get("/connectors/catalog", authenticate, async (req, res) => {
  try {
    const connectors = listEnabledConnectors();
    const items = connectors.map((connector) => ({
      id: connector.id,
      name: connector.name,
      provider: connector.provider,
      scope: connector.auth.scope,
      icon: connector.icon,
      category: connector.category,
      status: "connected",
      actions: connector.actions.map((action) => ({
        id: action.id,
        name: action.name,
        description: action.description,
      })),
    }));

    // An MCP connection is listed when it is admin-created (open to all, as in
    // GET /mcp/tools), when the caller is a system admin or created it (the
    // grant UI needs it), or when the caller holds a grant for it; a grant
    // limits the listed tools to the granted ones.
    const callerId = req.user!.id;
    const callerIsAdmin = req.user!.isAdmin === true;
    const mcpConnections = await getActiveConnections();
    const needsGrant = mcpConnections.filter(
      (c) => !c.creatorIsAdmin && !callerIsAdmin && c.createdBy !== callerId,
    );
    const permRows =
      needsGrant.length === 0
        ? []
        : await prisma.connectorPermission.findMany({
            where: {
              userId: callerId,
              connectorId: { in: needsGrant.map((c) => "mcp:" + c.id) },
            },
          });
    const permMap = new Map(permRows.map((r) => [r.connectorId, r.allowedActions]));

    const mcpItems = mcpConnections.flatMap((conn) => {
      let tools = conn.tools;
      if (needsGrant.includes(conn)) {
        const allowed = permMap.get("mcp:" + conn.id);
        if (!allowed) return [];
        if (!allowed.includes("*")) {
          tools = tools.filter((tool) => allowed.includes(tool.name));
        }
      }
      return [
        {
          id: `mcp:${conn.id}`,
          name: conn.name,
          provider: "mcp",
          scope: null,
          icon: null,
          category: "mcp",
          status: "connected",
          actions: tools.map((tool) => ({
            id: tool.name,
            name: tool.name,
            description: tool.description,
          })),
        },
      ];
    });

    return res.json({ items: [...items, ...mcpItems] });
  } catch (err) {
    console.error("[agents] connector catalog error:", err);
    return res.status(500).json({ error: "Failed to load connector catalog" });
  }
});

router.put("/:agentTokenId/permissions", authenticate, async (req, res) => {
  const agentTokenId = String(req.params.agentTokenId || "").trim();
  if (!agentTokenId)
    return res.status(400).json({ error: "agentTokenId is required" });

  const permissions = req.body?.permissions;
  if (!Array.isArray(permissions))
    return res.status(400).json({ error: "permissions must be an array" });

  try {
    const agentToken = await prisma.agentToken.findUnique({
      where: { id: agentTokenId },
      select: { id: true, userId: true, createdById: true },
    });
    if (!agentToken) return res.status(404).json({ error: "Agent not found" });

    const canManage =
      Boolean(req.user?.isAdmin) || req.user?.id === agentToken.createdById;
    if (!canManage) return res.status(403).json({ error: "Not authorized" });

    // Authorize `mcp:` connector grants before mutating anything: the
    // granter must be an admin or the creator of the target McpConnection.
    // Without this a non-admin who controls an agent could self-grant that
    // agent access to another tenant's MCP connection (cross-tenant
    // escalation, since invocation uses the connection's upstream apiKey).
    // Validate ALL mcp: grants up front so a rejection never partially
    // wipes the user's existing permissions via the deleteMany below.
    if (!req.user?.isAdmin) {
      const mcpConnectionIds = Array.from(
        new Set(
          permissions
            .filter(
              (perm) =>
                perm &&
                typeof perm.connectorId === "string" &&
                perm.connectorId.startsWith("mcp:"),
            )
            .map((perm) => perm.connectorId.slice("mcp:".length)),
        ),
      ) as string[];
      if (mcpConnectionIds.length > 0) {
        const connections = await prisma.mcpConnection.findMany({
          where: { id: { in: mcpConnectionIds } },
          select: { id: true, createdBy: true },
        });
        const ownerByConnectionId = new Map(
          connections.map((conn) => [conn.id, conn.createdBy]),
        );
        for (const connectionId of mcpConnectionIds) {
          const owner = ownerByConnectionId.get(connectionId);
          if (owner === undefined)
            return res
              .status(400)
              .json({ error: `Unknown MCP connection: mcp:${connectionId}` });
          if (owner !== req.user!.id)
            return res.status(403).json({
              error: `Not authorized to grant MCP connection mcp:${connectionId}`,
            });
        }
      }
    }

    const created = await prisma.$transaction(async (tx) => {
      await tx.connectorPermission.deleteMany({
        where: { userId: agentToken.userId },
      });

      const out = [];
      for (const perm of permissions) {
        // Defensively skip non-object / malformed entries (mirror the
        // `perm && typeof perm.connectorId === "string"` shape used by the
        // mcp-ownership filter above) so a bad entry never throws mid-loop.
        if (
          !perm ||
          typeof perm.connectorId !== "string" ||
          perm.connectorId.trim().length === 0 ||
          !Array.isArray(perm.allowedActions) ||
          perm.allowedActions.length === 0
        )
          continue;
        const record = await tx.connectorPermission.create({
          data: {
            connectorId: perm.connectorId,
            userId: agentToken.userId,
            allowedActions: perm.allowedActions,
            grantedBy: req.user!.id,
          },
          select: { id: true, connectorId: true, allowedActions: true },
        });
        out.push(record);
      }
      return out;
    });

    return res.json({ items: created });
  } catch (err) {
    console.error("[agents] permissions update error:", err);
    return res.status(500).json({ error: "Failed to update permissions" });
  }
});

// ── MCP authorization ──────────────────────────────────────────────────────────

/**
 * Returns the set of tool names the agent is permitted to call on a given
 * connection, or the sentinel "ALL" meaning every tool is allowed.
 *
 * - Admin-created connections are open to all active agents ("ALL").
 * - All other connections are default-deny: the agent needs a
 *   ConnectorPermission row for `{ connectorId: "mcp:" + conn.id, userId:
 *   agentUserId }` whose `allowedActions` lists the permitted tool names or
 *   the wildcard "*".
 */
async function getMcpToolPermissions(
  agentUserId: string,
  conn: { id: string; creatorIsAdmin: boolean },
): Promise<Set<string> | "ALL"> {
  if (conn.creatorIsAdmin) return "ALL";
  const row = await prisma.connectorPermission.findUnique({
    where: { connectorId_userId: { connectorId: "mcp:" + conn.id, userId: agentUserId } },
  });
  if (!row) return new Set<string>();
  if (row.allowedActions.includes("*")) return "ALL";
  return new Set(row.allowedActions);
}

// ── MCP tool discovery ─────────────────────────────────────────────────────────

/**
 * GET /api/agents/mcp/tools
 * Returns the tools from active MCP connections that the calling agent is
 * permitted to invoke. Admin-created connections are visible to all active
 * agents. All other connections are default-deny: the agent must have a
 * ConnectorPermission grant (managed via PUT /:agentTokenId/permissions)
 * whose allowedActions lists the permitted tool names or "*".
 */
router.get("/mcp/tools", byoaAuth, async (req, res) => {
  try {
    const agentUserId = req.agentToken!.userId;
    const connections = await getActiveConnections();

    // Batch-fetch permissions for all non-admin connections in one query.
    const nonAdminConns = connections.filter((c) => !c.creatorIsAdmin);
    const permRows = await prisma.connectorPermission.findMany({
      where: {
        userId: agentUserId,
        connectorId: { in: nonAdminConns.map((c) => "mcp:" + c.id) },
      },
    });
    const permMap = new Map(permRows.map((r) => [r.connectorId, r.allowedActions]));

    const tools = connections.flatMap((conn) => {
      if (conn.creatorIsAdmin) {
        // Admin-created connections are open to all active agents.
        return conn.tools.map((tool) => ({
          connectionId: conn.id,
          connectionName: conn.name,
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
      }
      // Non-admin connections: filter to only the tools the agent has a grant for.
      const allowed = permMap.get("mcp:" + conn.id);
      if (!allowed) return [];
      const allowAll = allowed.includes("*");
      return conn.tools
        .filter((tool) => allowAll || allowed.includes(tool.name))
        .map((tool) => ({
          connectionId: conn.id,
          connectionName: conn.name,
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
    });

    return res.json({ tools });
  } catch (err) {
    console.error("[agents] mcp tools error:", err);
    return res.status(500).json({ error: "Failed to load MCP tools" });
  }
});

// ── MCP tool invocation ────────────────────────────────────────────────────────

/**
 * POST /api/agents/mcp/call
 * Invokes an MCP tool on behalf of the agent.
 * Body: { connectionId, tool, arguments }
 */
router.post("/mcp/call", byoaAuth, async (req, res) => {
  const { connectionId, tool, arguments: toolArgs } = req.body || {};
  if (!connectionId || typeof connectionId !== "string") {
    return res.status(400).json({ error: "connectionId is required" });
  }
  if (!tool || typeof tool !== "string") {
    return res.status(400).json({ error: "tool is required" });
  }

  const startedAt = Date.now();
  const agentUserId = req.agentToken!.userId;
  let connectionName: string | undefined;

  try {
    // Validate tool name against the connection's discovered tools and the
    // per-agent ACL. Admin-created connections are open to all active agents.
    // Non-admin connections are default-deny: the agent needs a
    // ConnectorPermission grant (managed via PUT /:agentTokenId/permissions)
    // listing the permitted tool names (or "*"). See `docs/mcp-agents.md`.
    const connections = await getActiveConnections();
    const conn = connections.find((c) => c.id === connectionId);
    if (!conn) {
      logAuditEvent({
        agentId: agentUserId,
        action: "mcp.call",
        resourceType: "mcp_tool",
        resourceId: tool,
        details: { connectionId, reason: "connection_not_found" },
        success: false,
        durationMs: Date.now() - startedAt,
      });
      return res.status(404).json({ error: "MCP connection not found or inactive" });
    }
    connectionName = conn.name;

    // ACL check: admin-created connections are open to all; non-admin require a grant.
    const permitted = await getMcpToolPermissions(agentUserId, conn);
    if (permitted !== "ALL" && !permitted.has(tool)) {
      logAuditEvent({
        agentId: agentUserId,
        action: "mcp.call",
        resourceType: "mcp_tool",
        resourceId: tool,
        details: { connectionId, connectionName, reason: "permission_denied" },
        success: false,
        durationMs: Date.now() - startedAt,
      });
      return res.status(403).json({ error: "Agent is not permitted to call this tool on this connection" });
    }

    const knownTool = conn.tools.find((t) => t.name === tool);
    if (!knownTool) {
      logAuditEvent({
        agentId: agentUserId,
        action: "mcp.call",
        resourceType: "mcp_tool",
        resourceId: tool,
        details: { connectionId, connectionName, reason: "unknown_tool" },
        success: false,
        durationMs: Date.now() - startedAt,
      });
      return res
        .status(400)
        .json({ error: `Unknown tool "${tool}" on connection "${conn.name}"` });
    }

    const result = await mcpCallTool(
      connectionId,
      tool,
      typeof toolArgs === "object" && toolArgs !== null ? toolArgs : {},
    );

    logAuditEvent({
      agentId: agentUserId,
      action: "mcp.call",
      resourceType: "mcp_tool",
      resourceId: tool,
      details: {
        connectionId,
        connectionName,
        ...(result.success ? {} : { error: result.error }),
      },
      success: result.success,
      durationMs: Date.now() - startedAt,
    });

    if (!result.success) {
      return res.status(502).json({ error: result.error, content: null });
    }

    return res.json({ content: result.content });
  } catch (err) {
    console.error("[agents] mcp call error:", err);
    logAuditEvent({
      agentId: agentUserId,
      action: "mcp.call",
      resourceType: "mcp_tool",
      resourceId: tool,
      details: {
        connectionId,
        connectionName,
        error: err instanceof Error ? err.message : String(err),
      },
      success: false,
      durationMs: Date.now() - startedAt,
    });
    return res.status(500).json({ error: "MCP tool invocation failed" });
  }
});

/**
 * Gateway-caller check shared by GET /gateway-config and the token rotate
 * route: the bearer must be the token of a service-account user (a username
 * in SERVICE_ACCOUNT_USERNAMES, lib/serviceAccounts.ts). The gateway's own token row must also
 * be isActive and status "active", so a revoke or suspend of the gateway's row
 * locks its token out of both routes.
 */
async function authenticateGatewayCaller(
  authHeader: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!authHeader.startsWith("Bearer byoa_")) {
    return { ok: false, status: 401, error: "Gateway bearer token required" };
  }
  const rawToken = authHeader.slice("Bearer ".length);
  const gatewayAgent = await prisma.agentToken.findUnique({
    where: { token: rawToken },
    include: { agentUser: { select: { username: true } } },
  });
  if (
    !gatewayAgent ||
    !SERVICE_ACCOUNT_USERNAMES.includes(gatewayAgent.agentUser.username)
  ) {
    return { ok: false, status: 403, error: "Gateway token required" };
  }
  if (!gatewayAgent.isActive || gatewayAgent.status !== "active") {
    return { ok: false, status: 403, error: "Gateway token required" };
  }
  return { ok: true };
}

/** Constant-time string comparison; false on a length mismatch. */
function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * POST /api/agents/:id/token/rotate
 * Rotate an agent's bearer token; the replaced token stays valid as a bearer
 * for a short grace window (AGENT_TOKEN_ROTATE_GRACE_SECONDS, default 300 s).
 * Auth: the gateway's own token (Authorization: Bearer byoa_...) AND the
 * agent's CURRENT token (X-Agent-Token). Not `authenticate`: a byoa_ token
 * satisfies it; the previous token is never accepted as proof. X-Agent-Token
 * is a confirmation, not an independent credential: gateway-config hands
 * every agent's current token to the gateway bearer, so the gateway token
 * is the effective authority. A revoke or suspend of the gateway's own row
 * locks its token out of gateway-config and this route (active row required);
 * rotate that row here first to cut a leaked value at once (grace: previousToken).
 */
router.post("/:id/token/rotate", async (req, res) => {
  try {
    const gatewayAuth = await authenticateGatewayCaller(
      req.headers.authorization ?? "",
    );
    if (!gatewayAuth.ok) {
      return res.status(gatewayAuth.status).json({ error: gatewayAuth.error });
    }

    const agent = await prisma.agentToken.findUnique({
      where: { id: req.params.id },
      include: { agentUser: { select: { isDeleted: true, isActive: true } } },
    });
    if (!agent || agent.agentUser.isDeleted) {
      return res.status(404).json({ error: "Agent not found" });
    }
    if (
      agent.isActive !== true ||
      agent.status !== "active" ||
      agent.agentUser.isActive !== true
    ) {
      return res.status(403).json({ error: "Agent is not active" });
    }

    const provided = req.header("x-agent-token") ?? "";
    if (!tokensEqual(provided, agent.token)) {
      return res.status(403).json({ error: "Current agent token required" });
    }

    const graceMs = rotateGraceMs();
    const rotated = await rotateAgentToken(agent.id, agent.token, new Date(), graceMs);
    const graceSeconds = graceMs / 1000;
    const previousTokenExpiresAt = rotated.previousTokenExpiresAt.toISOString();

    logAuditEvent({
      agentId: agent.userId,
      action: "agent.token.rotate",
      resourceType: "agent_token",
      resourceId: agent.id,
      details: { graceSeconds, previousTokenExpiresAt },
    });

    res.set("Cache-Control", "no-store");
    return res.json({
      agentId: agent.id,
      token: rotated.token,
      previousTokenExpiresAt,
      graceSeconds,
    });
  } catch (err) {
    if (err instanceof RotateConflictError) {
      return res.status(409).json({
        error: "Token was rotated concurrently; retry with the current token",
      });
    }
    // Log the error class only: an ORM error message can echo query values,
    // and the rotate update carries token values.
    console.error(
      "[agents] token rotate error:",
      err instanceof Error ? err.name : typeof err,
    );
    return res.status(500).json({ error: "Failed to rotate agent token" });
  }
});

export { router as agentRoutes };
