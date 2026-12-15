/**
 * PATCH /api/agents/:id: isActive:true must not re-enable a token whose
 * status is not active, also when the status changes between the handler's
 * read and its write. New file because no mocked PATCH /:id test exists.
 */

type Row = {
  id: string;
  name: string;
  mentionKey: string;
  userId: string;
  isActive: boolean;
  status: string;
  webhookUrl?: string | null;
  description?: string | null;
  previousToken?: string | null;
  previousTokenExpiresAt?: Date | null;
};
// `row` is the database. `afterRead` runs once right after the handler's
// first read, so a test can change the row the way a concurrent request would.
let row: Row | null = null;
let afterRead: (() => void) | null = null;
let updateError: Error | null = null;
const tokenUpdate = jest.fn();

jest.mock("../lib/prisma", () => {
  const prismaMock: Record<string, unknown> = {
    agentToken: {
      findUnique: jest.fn(async () => {
        const snapshot = row && { ...row };
        const hook = afterRead;
        afterRead = null;
        hook?.();
        return snapshot;
      }),
      // Answers as the database does for the given where clause: a row that
      // does not match every key gives P2025 and nothing is written.
      update: (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        tokenUpdate(args);
        if (updateError) return Promise.reject(updateError);
        const { Prisma } = jest.requireActual("@prisma/client");
        const matches =
          row !== null &&
          Object.entries(args.where).every(
            ([k, v]) => (row as Record<string, unknown>)[k] === v,
          );
        if (!matches) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError("not found", {
              code: "P2025",
              clientVersion: "test",
            }),
          );
        }
        row = { ...row!, ...args.data } as Row;
        return Promise.resolve({ ...row });
      },
    },
    roomParticipant: { findMany: jest.fn(async () => [{ roomId: "r-1" }]) },
    // The row lock read: the isActive stored at that moment.
    $queryRaw: jest.fn(async () => (row ? [{ isActive: row.isActive }] : [])),
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb(prismaMock),
    ),
  };
  return { __esModule: true, default: prismaMock, prisma: prismaMock };
});

jest.mock("../services/auditService", () => ({ logAuditEvent: jest.fn() }));
jest.mock("../connectors/mcp/mcpBridge", () => ({
  getActiveConnections: jest.fn(),
  callTool: jest.fn(),
}));
jest.mock("../connectors/registry", () => ({
  listEnabledConnectors: jest.fn().mockReturnValue([]),
  initConnectors: jest.fn(),
}));
jest.mock("../middleware/auth", () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: "admin-1", isAdmin: true };
    next();
  },
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "./helpers/loopbackRequest";
import { agentRoutes } from "../routes/agents";

const emit = jest.fn();

function buildApp() {
  const app = express();
  app.use(express.json());
  app.set("io", { to: () => ({ emit }) });
  app.use("/api/agents", agentRoutes);
  return app;
}

const patch = (body: Record<string, unknown>) =>
  request(buildApp()).patch("/api/agents/tok-1").send(body);

beforeEach(() => {
  afterRead = null;
  updateError = null;
  tokenUpdate.mockClear();
  emit.mockClear();
});

describe("PATCH /api/agents/:id isActive vs status", () => {
  it.each([
    ["revoked", true, 409],
    ["pending", true, 409],
    ["rejected", true, 409],
    ["revoked", false, 200],
    ["active", true, 200],
  ])("status %s, isActive %s -> %i", async (status, isActive, code) => {
    row = {
      id: "tok-1",
      name: "bot",
      mentionKey: "bot",
      userId: "u-1",
      // an active token is unsuspended only when it is currently suspended
      isActive: status === "active" ? false : !isActive,
      status,
    };

    const res = await patch({ isActive });

    expect(res.status).toBe(code);
    if (code === 409) {
      expect(res.body.error).toContain("/activate");
      expect(tokenUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    } else {
      expect(tokenUpdate).toHaveBeenCalledTimes(1);
      expect(res.body.isActive).toBe(isActive);
      // both 200 rows flip isActive, so the status warning must reach the room
      expect(emit).toHaveBeenCalledWith("agent:warning", expect.anything());
    }
  });

  it("no isActive in the body: metadata update unchanged on a revoked token", async () => {
    row = { id: "tok-1", name: "bot", mentionKey: "bot", userId: "u-1", isActive: false, status: "revoked" };

    const res = await patch({ description: "x" });

    expect(res.status).toBe(200);
    expect(tokenUpdate.mock.calls[0][0].data).toEqual({ description: "x" });
  });
});

describe("PATCH /api/agents/:id status changes between read and write", () => {
  const active: Row = {
    id: "tok-1",
    name: "bot",
    mentionKey: "bot",
    userId: "u-1",
    isActive: false,
    status: "active",
    webhookUrl: "https://old.example/hook",
    description: "old",
  };

  it.each([
    ["revoked"],
    ["pending"],
    ["rejected"],
  ])(
    "isActive true: status becomes %s after the read -> 409 with the current status, nothing written",
    async (flipped) => {
      row = { ...active };
      afterRead = () => {
        row = { ...row!, status: flipped, isActive: false };
      };

      const res = await patch({
        isActive: true,
        webhookUrl: "https://new.example/hook",
        description: "new",
      });

      expect(res.status).toBe(409);
      expect(res.body.error).toContain(`status is ${flipped}`);
      expect(res.body.error).toContain("/activate");
      expect(row).toMatchObject({
        status: flipped,
        isActive: false,
        webhookUrl: "https://old.example/hook",
        description: "old",
      });
      expect(emit).not.toHaveBeenCalled();
    },
  );

  it("isActive true: row deleted after the read -> 404, no warning", async () => {
    row = { ...active };
    afterRead = () => {
      row = null;
    };

    const res = await patch({ isActive: true, description: "new" });

    expect(res.status).toBe(404);
    expect(emit).not.toHaveBeenCalled();
  });

  it("isActive true: status is active again on the second read -> 409 asking to retry", async () => {
    // the write found no match (revoked at that moment), the row is active again at the second read
    row = { ...active };
    const { Prisma } = jest.requireActual("@prisma/client");
    updateError = new Prisma.PrismaClientKnownRequestError("not found", {
      code: "P2025",
      clientVersion: "test",
    });

    const res = await patch({ isActive: true });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("changed during the request");
    expect(res.body.error).not.toContain("status is active");
    expect(emit).not.toHaveBeenCalled();
  });

  it("isActive true: a write error other than P2025 -> 500, no 409, no warning", async () => {
    row = { ...active };
    // a Prisma error with its own code: only P2025 means "no row matched"
    const { Prisma } = jest.requireActual("@prisma/client");
    updateError = new Prisma.PrismaClientKnownRequestError("pool timeout", {
      code: "P2024",
      clientVersion: "test",
    });

    const res = await patch({ isActive: true });

    expect(res.status).toBe(500);
    expect(emit).not.toHaveBeenCalled();
  });

  it("isActive true on an active row: the write is conditioned on the status", async () => {
    row = { ...active };

    const res = await patch({ isActive: true });

    expect(res.status).toBe(200);
    expect(tokenUpdate.mock.calls[0][0].where).toEqual({
      id: "tok-1",
      status: "active",
    });
  });

  it.each([
    ["isActive false", { isActive: false }],
    ["no isActive", { description: "x" }],
  ])("%s: the write is not conditioned on the status", async (_n, body) => {
    row = { ...active, isActive: true, status: "revoked" };

    const res = await patch(body);

    expect(res.status).toBe(200);
    expect(tokenUpdate.mock.calls[0][0].where).toEqual({ id: "tok-1" });
  });
});

describe("PATCH /api/agents/:id isActive that is not a boolean", () => {
  it.each([[null], ["false"], ["true"], [0], [1], [{}], [[]]])(
    "%p -> 400 and nothing written",
    async (value) => {
      row = {
        id: "tok-1",
        name: "bot",
        mentionKey: "bot",
        userId: "u-1",
        isActive: true,
        status: "active",
      };

      const res = await patch({ isActive: value, description: "new" });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("isActive must be a boolean");
      expect(tokenUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    },
  );
});

describe("PATCH /api/agents/:id warning follows the stored change", () => {
  // `readAs` is the isActive the handler's read sees, `thenAs` what another
  // request stores right after that read.
  it.each([
    ["activate", true, true, false, "activated"],
    ["activate", true, false, true, null],
    ["activate", true, false, false, "activated"],
    ["activate", true, true, true, null],
    ["suspend", false, false, true, "suspended"],
    ["suspend", false, true, false, null],
    ["suspend", false, true, true, "suspended"],
    ["suspend", false, false, false, null],
  ])(
    "%s (isActive %s), read %s, stored %s after the read -> %s",
    async (_n, isActive, readAs, thenAs, event) => {
      row = {
        id: "tok-1",
        name: "bot",
        mentionKey: "bot",
        userId: "u-1",
        isActive: readAs as boolean,
        status: "active",
      };
      afterRead = () => {
        row = { ...row!, isActive: thenAs as boolean };
      };

      const res = await patch({ isActive });

      expect(res.status).toBe(200);
      expect(res.body.isActive).toBe(isActive);
      if (event) {
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledWith(
          "agent:warning",
          expect.objectContaining({ type: event }),
        );
      } else {
        expect(emit).not.toHaveBeenCalled();
      }
    },
  );
});

describe("PATCH /api/agents/:id suspend clears the rotated-out token", () => {
  it.each([
    ["an active agent", true],
    ["an already inactive agent", false],
  ])("%s: previousToken and its expiry are cleared", async (_n, stored) => {
    row = {
      id: "tok-1",
      name: "bot",
      mentionKey: "bot",
      userId: "u-1",
      isActive: stored,
      status: "active",
      previousToken: "old",
      previousTokenExpiresAt: new Date(),
    } as Row;

    const res = await patch({ isActive: false });

    expect(res.status).toBe(200);
    expect(row).toMatchObject({
      previousToken: null,
      previousTokenExpiresAt: null,
    });
  });
});
