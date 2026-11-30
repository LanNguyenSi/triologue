/**
 * POST /api/agents/message: the message content bound (routes/agents.ts).
 *
 * The route accepted content of any size: the body limit is express.json's
 * 10 MB (index.ts), so one send could carry an arbitrarily long string
 * straight into a Message insert, up to maxMessagesPerMinute (1-60, default 5)
 * times per agent per minute. The socket `message:send` handler and
 * POST /api/batch/messages already take their bound from the message create
 * schema (utils/validation.ts, validateMessageContent); the route now does the
 * same, on the raw content the caller sent, before the unstorable-character
 * check, the control-string check, the participation query and the
 * near-duplicate map, so all three answer the same schema message for the same
 * content.
 *
 * Harness: agent-message-thread.test.ts (agentRoutes on a throwaway express
 * app, `../lib/prisma` and the route's other module boundaries mocked). Runs
 * without RUN_DB_TESTS. Each test has its own room and token row, so the
 * 5-second near-duplicate check and the per-minute limiter never couple two
 * tests.
 *
 * Mutation guards:
 *   - drop the contentError return -> the 10,001-character test answers 201
 *     (its room has a participant row, so the send reaches message.create)
 *   - move the check below the participation query -> the "no participation
 *     lookup" assertion fails
 *   - move the bound below the unstorable-character check -> the over-long NUL
 *     test answers the Postgres message instead of the bound
 *   - move the bound below the control-string check -> the over-long
 *     `NO_REPLY` send answers 422 instead of the bound
 *   - move the bound below the near-duplicate block -> the over-long
 *     near-duplicate test answers 429 instead of the bound. The map is written
 *     only after the store, so the "does not seed the duplicate check" test on
 *     its own does not guard the bound's position: a bound moved below the
 *     dedup block still answers 400 there.
 *   - validate `trimmedContent` instead of the raw `content` -> the send whose
 *     raw length is past the bound but whose trimmed length is at it is
 *     accepted instead of refused
 *   - answer 422 instead of 400 -> the refused tests fail
 */

type AgentTokenRow = {
  id: string;
  userId: string;
  status: "active" | "pending" | "rejected";
  isActive: boolean;
  config: Record<string, unknown>;
  agentUser: { id: string; isActive: boolean; displayName: string };
};

const agentTokens: Record<string, AgentTokenRow> = {};
let participantKeys = new Set<string>(); // `${userId}:${roomId}`
let createdMessages: Array<Record<string, unknown>> = [];

const batchUser = {
  id: "user-batch",
  username: "user_batch",
  userType: "HUMAN",
  displayName: "Batch User",
  isAdmin: false,
};

jest.mock("../lib/prisma", () => {
  const prismaMock: Record<string, unknown> = {
    agentToken: {
      findUnique: jest.fn(async ({ where }: { where: { token?: string } }) =>
        where.token !== undefined ? (agentTokens[where.token] ?? null) : null,
      ),
      // Previous-token (rotation grace) lookup: no row ever has one here.
      findFirst: jest.fn(async () => null),
      update: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
    },
    roomParticipant: {
      findUnique: jest.fn(
        async ({
          where,
        }: {
          where: { userId_roomId: { userId: string; roomId: string } };
        }) => {
          const { userId, roomId } = where.userId_roomId;
          return participantKeys.has(`${userId}:${roomId}`)
            ? { userId, roomId }
            : null;
        },
      ),
      // POST /api/batch/messages reads the caller's rooms in one query.
      findMany: jest.fn(async () => []),
    },
    // getLinkedProjectStatus: no room here is linked to a project.
    project: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    thread: {
      findUnique: jest.fn(async () => null),
      update: jest.fn(async () => ({})),
    },
    message: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdMessages.push(data);
        return {
          id: `msg-${createdMessages.length}`,
          ...data,
          threadId: null,
          sender: {
            id: data.senderId,
            username: "agent_test",
            displayName: "Test Agent",
            userType: "AI_AGENT",
            avatar: null,
          },
          reactions: [],
        };
      }),
    },
    task: { findMany: jest.fn(async () => []) },
    room: { update: jest.fn(async () => ({})) },
  };
  return { __esModule: true, default: prismaMock };
});

const mockLogAuditEvent = jest.fn();
jest.mock("../services/auditService", () => ({
  logAuditEvent: (...args: unknown[]) => mockLogAuditEvent(...args),
}));

jest.mock("../services/inboxService", () => ({
  createMentionInboxItems: jest.fn(async () => undefined),
}));

jest.mock("../plugins/manager", () => ({
  pluginManager: { emit: jest.fn(async () => undefined) },
}));

jest.mock("../services/mentionLimiter", () => ({
  getMentionBudget: jest.fn(),
}));

jest.mock("../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("../connectors/mcp/mcpBridge", () => ({
  getActiveConnections: jest.fn(),
  callTool: jest.fn(),
}));

jest.mock("../connectors/registry", () => ({
  listEnabledConnectors: jest.fn().mockReturnValue([]),
  initConnectors: jest.fn(),
}));

// The agent route authenticates through byoaAuth; the batch route reads
// req.user. Both shapes are served by one mock.
jest.mock("../middleware/auth", () => ({
  authenticate: (
    req: { user?: unknown },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = batchUser;
    next();
  },
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "./helpers/loopbackRequest";
import prisma from "../lib/prisma";
import { agentRoutes } from "../routes/agents";
import { batchRoutes } from "../routes/batch";
import { validateMessageContent } from "../utils/validation";

// The bound and its message live in one place (utils/validation.ts):
// messageSchemas.create's `content` rule is `.max(10000)` with this message.
const LIMIT = 10000;
const OVERLONG_MESSAGE = "Message cannot exceed 10,000 characters";
/** One character past the bound, a single repeated token. */
const OVERLONG = "x".repeat(LIMIT + 1);
/** At the bound. */
const AT_LIMIT = "y".repeat(LIMIT);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.set("io", ioMock);
  app.use("/api/agents", agentRoutes);
  app.use("/api/batch", batchRoutes);
  return app;
}

const mockRoomEmit = jest.fn();
const ioMock = { to: jest.fn(() => ({ emit: mockRoomEmit })) };

const TOKEN = "byoa_length_test_token";
const AGENT_USER = "user-agent-length";

let roomSeq = 0;
let tokenSeq = 0;
/** A fresh room per test: the agent is a participant in it. */
function freshRoom(): string {
  roomSeq += 1;
  const roomId = `room-${roomSeq}`;
  participantKeys.add(`${AGENT_USER}:${roomId}`);
  return roomId;
}

function post(body: Record<string, unknown>) {
  return request(buildApp())
    .post("/api/agents/message")
    .set("Authorization", `Bearer ${TOKEN}`)
    .send(body);
}

beforeEach(() => {
  for (const k of Object.keys(agentTokens)) delete agentTokens[k];
  tokenSeq += 1;
  agentTokens[TOKEN] = {
    // A fresh row id per test: the per-minute limiter is keyed by it.
    id: `token-row-${tokenSeq}`,
    userId: AGENT_USER,
    status: "active",
    isActive: true,
    config: {},
    agentUser: { id: AGENT_USER, isActive: true, displayName: "Test Agent" },
  };
  participantKeys = new Set();
  createdMessages = [];
  mockLogAuditEvent.mockReset();
  mockRoomEmit.mockReset();
  ioMock.to.mockClear();
  (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
  (prisma.project.findFirst as jest.Mock).mockClear();
  (prisma.thread.findUnique as jest.Mock).mockClear();
  (prisma.message.create as jest.Mock).mockClear();
});

describe("POST /api/agents/message, content length bound", () => {
  it("accepts content at the bound (10,000 characters) and stores it", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: AT_LIMIT });

    expect(res.status).toBe(201);
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
    expect(createdMessages).toHaveLength(1);
    expect(createdMessages[0]).toMatchObject({ roomId, content: AT_LIMIT });
    expect((createdMessages[0] as { content: string }).content).toHaveLength(LIMIT);
  });

  it("refuses 10,001 characters with the schema message, before any query, write or broadcast", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: OVERLONG });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(prisma.roomParticipant.findUnique).not.toHaveBeenCalled();
    expect(prisma.project.findFirst).not.toHaveBeenCalled();
    expect(prisma.thread.findUnique).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(ioMock.to).not.toHaveBeenCalled();
    expect(mockRoomEmit).not.toHaveBeenCalledWith("message:new", expect.anything());
    expect(mockLogAuditEvent).not.toHaveBeenCalled();
  });

  it("refuses content whose raw length is past the bound even when trimming brings it to it (the bound is measured on the raw content)", async () => {
    const roomId = freshRoom();
    // Raw 10,006 characters, trimmed 10,000: a check on the trimmed value
    // would accept this send, as the socket and batch paths would not.
    const rawOverlong = `   ${AT_LIMIT}   `;

    const res = await post({ roomId, content: rawOverlong });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(prisma.roomParticipant.findUnique).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("refuses a 10,001-character content wrapped in blanks (the bound is measured on the raw content)", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: `  ${OVERLONG}   ` });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("a refused send does not seed the near-duplicate check, so the shortened retry succeeds", async () => {
    const roomId = freshRoom();
    // Same single token, so the two texts are as similar as the dedup check
    // gets: had the refused send seeded the map, this retry would answer 429
    // "Duplicate message detected within 5 seconds".
    const refused = await post({
      roomId,
      content: Array(2501).fill("dup").join(" "),
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: OVERLONG_MESSAGE });

    const retried = await post({
      roomId,
      content: Array(2500).fill("dup").join(" "),
    });

    expect(retried.status).toBe(201);
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
  });

  it("answers the bound, not the near-duplicate 429, for an over-long near-duplicate of a stored message (the bound runs before the dedup check)", async () => {
    const roomId = freshRoom();
    // A stored message seeds the near-duplicate map (it is written only after
    // the store), so the over-long retry below is a real dedup hit: one token
    // on both sides, similarity 1. Below the dedup block the bound would never
    // be reached and this send would answer 429.
    const stored = await post({ roomId, content: "dup" });
    expect(stored.status).toBe(201);

    const res = await post({
      roomId,
      content: Array(2501).fill("dup").join(" "),
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
  });

  it("answers the bound, not the control-string 422, for over-long content that opens with a control string (the bound runs before that check)", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: `NO_REPLY${OVERLONG}` });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(res.body).not.toHaveProperty("filtered");
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("answers the bound, not the unstorable-character message, for over-long content carrying a NUL (the bound runs before that check)", async () => {
    const roomId = freshRoom();

    const res = await post({
      roomId,
      content: `${OVERLONG}\u0000`,
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("a non-string content keeps the existing 400", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: 42 });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "roomId and non-empty content are required",
    });
    expect(prisma.roomParticipant.findUnique).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("a missing roomId keeps the existing 400 whatever the content length", async () => {
    const res = await post({ content: AT_LIMIT });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "roomId and non-empty content are required",
    });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });
});

// One content, the three write paths, one answer. The socket `message:send`
// handler and POST /api/batch/messages pass their raw content through
// validateMessageContent before their first query (socketService.ts,
// routes/batch.ts); this route now does the same, so all three name the same
// bound for the same string.
describe("the same 10,001-character content on the HTTP entry points", () => {
  it("POST /api/agents/message answers the schema message", async () => {
    const roomId = freshRoom();

    const res = await post({ roomId, content: OVERLONG });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: OVERLONG_MESSAGE });
  });

  it("POST /api/batch/messages answers the same message for the same content, and writes nothing", async () => {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValueOnce([
      { roomId: "room-batch" },
    ]);

    const res = await request(buildApp())
      .post("/api/batch/messages")
      .send({ messages: [{ roomId: "room-batch", content: OVERLONG }] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [{ roomId: "room-batch", error: OVERLONG_MESSAGE }],
    });
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  it("the bound is validateMessageContent's answer, the function all three paths call", () => {
    expect(validateMessageContent(OVERLONG)).toBe(OVERLONG_MESSAGE);
    expect(validateMessageContent(AT_LIMIT)).toBeNull();
    // socketService.ts (message:send) and routes/batch.ts are pinned to this
    // same function by their own suites: socketService.test.ts
    // "socketHandler, message:send: content length and type bound" and
    // batch-messages-length.test.ts "POST /api/batch/messages: per-message
    // content bound"; both assert this literal message for 10,001 characters.
    expect(OVERLONG).toHaveLength(LIMIT + 1);
  });
});
