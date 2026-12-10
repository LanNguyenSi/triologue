/**
 * GET /api/agents/tasks/:taskId/context lists connector actions that run with
 * the task creator's integration token. Room members may read the context,
 * but only the agent the task is assigned to may make the server resolve
 * that token, so a non-assignee never learns which connectors the creator
 * has linked.
 *
 * Own file because no existing suite mounts this route with task fixtures.
 */

const agentTokens: Record<string, unknown> = {};
const tasks: Record<string, unknown> = {};
let roomMembers: Array<{ userId: string; roomId: string }> = [];

jest.mock("../lib/prisma", () => ({
  __esModule: true,
  default: {
    agentToken: {
      findUnique: jest.fn(
        async ({ where }: { where: { token?: string } }) =>
          (where.token !== undefined ? agentTokens[where.token] : null) ?? null,
      ),
      findFirst: jest.fn(async () => null),
    },
    task: {
      findUnique: jest.fn(
        async ({ where }: { where: { id: string } }) => tasks[where.id] ?? null,
      ),
    },
    roomParticipant: {
      findUnique: jest.fn(
        async ({
          where,
        }: {
          where: { userId_roomId: { userId: string; roomId: string } };
        }) =>
          roomMembers.find(
            (m) =>
              m.userId === where.userId_roomId.userId &&
              m.roomId === where.userId_roomId.roomId,
          ) ?? null,
      ),
    },
    projectAttachment: { findMany: jest.fn(async () => []) },
    taskAttachment: { findMany: jest.fn(async () => []) },
    agentMemoryEntry: { findMany: jest.fn(async () => []) },
  },
}));

const mockResolveToken = jest.fn();
jest.mock("../services/tokenManager", () => ({
  resolveToken: (...args: unknown[]) => mockResolveToken(...args),
}));

jest.mock("../connectors/registry", () => ({
  listEnabledConnectors: jest.fn(() => [
    {
      id: "jira",
      auth: { provider: "atlassian", scope: "jira" },
      actions: [
        {
          id: "getIssue",
          name: "Get issue",
          description: "Read one issue",
          input: { type: "object", properties: {} },
        },
      ],
    },
  ]),
  initConnectors: jest.fn(),
}));

jest.mock("../middleware/auth", () => ({
  authenticate: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "./helpers/loopbackRequest";
import { agentRoutes } from "../routes/agents";

const app = express();
app.use(express.json());
app.use("/api/agents", agentRoutes);

const ASSIGNEE_TOKEN = "byoa_assignee";
const MEMBER_TOKEN = "byoa_member";

function agentRow(userId: string) {
  return {
    userId,
    status: "active",
    isActive: true,
    agentUser: { id: userId, isActive: true, displayName: userId },
  };
}

beforeEach(() => {
  mockResolveToken.mockReset();
  mockResolveToken.mockResolvedValue("creator-access-token");
  for (const k of Object.keys(agentTokens)) delete agentTokens[k];
  for (const k of Object.keys(tasks)) delete tasks[k];
  agentTokens[ASSIGNEE_TOKEN] = agentRow("agent-assignee");
  agentTokens[MEMBER_TOKEN] = agentRow("agent-member");
  roomMembers = [{ userId: "agent-member", roomId: "room-1" }];
  tasks["task-1"] = {
    id: "task-1",
    projectId: "project-1",
    title: "Task",
    description: "",
    priority: "medium",
    status: "todo",
    assignedTo: "agent-assignee",
    createdBy: "creator-1",
    createdAt: new Date(0),
    usedMemoryIds: [],
    project: {
      id: "project-1",
      name: "Project",
      description: "",
      roomId: "room-1",
    },
  };
});

function connectorActionIds(body: { actions: Array<{ type: string; id: string }> }) {
  return body.actions.filter((a) => a.type === "connector").map((a) => a.id);
}

describe("GET /api/agents/tasks/:taskId/context connector actions", () => {
  it("lists connector actions for the assigned agent from the task creator's token", async () => {
    const res = await request(app)
      .get("/api/agents/tasks/task-1/context")
      .set("Authorization", `Bearer ${ASSIGNEE_TOKEN}`);

    expect(res.status).toBe(200);
    expect(connectorActionIds(res.body)).toEqual(["getIssue"]);
    expect(mockResolveToken).toHaveBeenCalledWith("atlassian", "jira", "creator-1");
  });

  it("returns the context without connector actions to a room member who is not the assignee, and resolves no token", async () => {
    const res = await request(app)
      .get("/api/agents/tasks/task-1/context")
      .set("Authorization", `Bearer ${MEMBER_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.task.id).toBe("task-1");
    expect(connectorActionIds(res.body)).toEqual([]);
    expect(res.body.actions.some((a: { id: string }) => a.id === "task.updateStatus")).toBe(true);
    expect(mockResolveToken).not.toHaveBeenCalled();
  });
});
