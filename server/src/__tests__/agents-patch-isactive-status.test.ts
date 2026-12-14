/**
 * PATCH /api/agents/:id: isActive:true must not re-enable a token whose
 * status is not active. New file because no mocked PATCH /:id test exists.
 */

type Row = {
  id: string;
  name: string;
  mentionKey: string;
  userId: string;
  isActive: boolean;
  status: string;
};
let row: Row | null = null;
const tokenUpdate = jest.fn();

jest.mock("../lib/prisma", () => {
  const prismaMock: Record<string, unknown> = {
    agentToken: {
      findUnique: jest.fn(async () => row),
      update: (args: { data: Record<string, unknown> }) => {
        tokenUpdate(args);
        return Promise.resolve({ id: "tok-1", ...row, ...args.data });
      },
    },
    roomParticipant: { findMany: jest.fn(async () => [{ roomId: "r-1" }]) },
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
