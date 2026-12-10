/**
 * Assigning a task to an agent on the project task routes. An agent acts with
 * the task creator's connected accounts (connectors/proxy.ts resolves the
 * token from task.createdBy) and read actions need no approval, so
 * PATCH /api/projects/tasks/:id and PUT /api/projects/:projectId/tasks/:id
 * (updateTask) answer 403 when someone who is neither the task's createdBy
 * nor an admin changes assignedTo to an agent. Assigning to a human, keeping
 * the current assignee and a creator or admin assigning stay 200;
 * POST /api/projects/:id/tasks (createTask, actor is the creator) still
 * assigns to an agent.
 *
 * Why not projects-task-length-bounds.test.ts: that harness pins one fixed
 * actor, while every row here varies the actor, the creator and the target.
 *
 * Mutation-check intent: dropping the agent guard in updateTask turns the
 * non-creator rows that target an agent into 200s; making it compare
 * against the project owner (or the current assignee) instead of createdBy,
 * or letting an admin or a null createdBy through, flips the creator, admin
 * and null-creator rows; treating only AI_AGENT as an agent turns the legacy
 * agent-type row into a 200; letting an unresolvable target pass turns the
 * missing-user row into a 200; blocking createTask would fail the create row.
 */

let currentUser: {
  id: string;
  username: string;
  userType: string;
  displayName: string;
  isAdmin: boolean;
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    (req as { user: unknown }).user = currentUser;
    next();
  },
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    project: { findUnique: jest.fn() },
    roomParticipant: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    task: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    agentAuditLog: { create: jest.fn() },
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../services/inboxService', () => ({
  createInboxItems: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/resultRouterService', () => ({
  onTaskStatusChanged: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/taskPushService', () => ({
  emitTaskAssignedIfAgent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../plugins/manager', () => ({
  pluginManager: {
    emit: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn(),
    isPluginActive: jest.fn().mockReturnValue(false),
  },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { projectRoutes } from '../routes/projects';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectRoutes);
  app.set('io', null);
  return app;
}

function human(id: string, isAdmin = false) {
  return { id, username: id, userType: 'HUMAN', displayName: id, isAdmin };
}

const OWNER = human('owner-1');
const CREATOR = human('creator-1');
const ASSIGNEE = human('assignee-1');
const ADMIN_ASSIGNEE = human('admin-1', true);

const PROJECT_RECORD = {
  id: 'project-1',
  ownerId: OWNER.id,
  roomId: null,
  teamMemberIds: [CREATOR.id, ASSIGNEE.id, ADMIN_ASSIGNEE.id, 'human-2', 'agent-1', 'legacy-agent-1', 'ghost-1'],
};

// userType per team member id; 'ghost-1' resolves to no user row at all.
const USER_TYPES: Record<string, string> = {
  [OWNER.id]: 'HUMAN',
  [CREATOR.id]: 'HUMAN',
  [ASSIGNEE.id]: 'HUMAN',
  [ADMIN_ASSIGNEE.id]: 'HUMAN',
  'human-2': 'HUMAN',
  'agent-1': 'AI_AGENT',
  'legacy-agent-1': 'AI_ICE',
};

function taskRecord(overrides: Record<string, unknown>) {
  return {
    id: 'task-1',
    projectId: 'project-1',
    createdBy: CREATOR.id,
    title: 'old title',
    description: null,
    status: 'todo',
    assignedTo: ASSIGNEE.id,
    reviewedBy: null,
    priority: 'medium',
    dueDate: null,
    usedMemoryIds: [],
    handoffNote: null,
    project: PROJECT_RECORD,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = OWNER;
  (prisma.project.findUnique as jest.Mock).mockResolvedValue(PROJECT_RECORD);
  (prisma.user.findUnique as jest.Mock).mockImplementation(
    ({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id in USER_TYPES ? { userType: USER_TYPES[where.id] } : null,
      ),
  );
  (prisma.task.create as jest.Mock).mockImplementation(
    ({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'task-2', reviewedBy: null, ...data }),
  );
  (prisma.task.update as jest.Mock).mockImplementation(
    ({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...taskRecord({}), ...data }),
  );
  (prisma.agentAuditLog.create as jest.Mock).mockResolvedValue({});
});

type AssignCase = {
  label: string;
  actor: ReturnType<typeof human>;
  task: Record<string, unknown>;
  assignedTo: string;
  status: number;
};

// The reassignment gate that already exists (owner or current assignee) runs
// first, so every actor here is the owner or the current assignee.
const cases: AssignCase[] = [
  { label: 'a non-creator owner assigns to an agent', actor: OWNER, task: {}, assignedTo: 'agent-1', status: 403 },
  { label: 'a non-creator current assignee assigns to an agent', actor: ASSIGNEE, task: {}, assignedTo: 'agent-1', status: 403 },
  { label: 'a non-creator owner assigns to a legacy agent type', actor: OWNER, task: {}, assignedTo: 'legacy-agent-1', status: 403 },
  { label: 'a non-creator owner assigns to a user that cannot be resolved', actor: OWNER, task: {}, assignedTo: 'ghost-1', status: 403 },
  { label: 'an owner assigns to an agent on a task without a creator (createdBy null)', actor: OWNER, task: { createdBy: null }, assignedTo: 'agent-1', status: 403 },
  { label: 'the creator who owns the project assigns to an agent', actor: OWNER, task: { createdBy: OWNER.id }, assignedTo: 'agent-1', status: 200 },
  { label: 'the creator who is the current assignee assigns to an agent', actor: ASSIGNEE, task: { createdBy: ASSIGNEE.id }, assignedTo: 'agent-1', status: 200 },
  { label: 'an admin who is not the creator assigns to an agent', actor: ADMIN_ASSIGNEE, task: { assignedTo: ADMIN_ASSIGNEE.id }, assignedTo: 'agent-1', status: 200 },
  { label: 'a non-creator owner assigns to a human', actor: OWNER, task: {}, assignedTo: 'human-2', status: 200 },
  { label: 'a non-creator owner keeps the agent that is already assignee', actor: OWNER, task: { assignedTo: 'agent-1' }, assignedTo: 'agent-1', status: 200 },
];

describe('PATCH/PUT task update: assigning to an agent', () => {
  // Both update endpoints mount the same handler; every row runs against
  // both so neither mount can regress without a failing row.
  const updateRoutes = [
    (app: express.Express) => request(app).put('/api/projects/project-1/tasks/task-1'),
    (app: express.Express) => request(app).patch('/api/projects/tasks/task-1'),
  ];

  it.each(cases)('$label answers $status on both routes', async ({ actor, task, assignedTo, status }) => {
    for (const run of updateRoutes) {
      currentUser = actor;
      (prisma.task.findUnique as jest.Mock).mockResolvedValue(taskRecord(task));
      (prisma.task.update as jest.Mock).mockClear();

      const res = await run(buildApp()).send({ assignedTo });

      expect(res.status).toBe(status);
      if (status === 200) {
        expect(prisma.task.update as jest.Mock).toHaveBeenCalledTimes(1);
        expect((prisma.task.update as jest.Mock).mock.calls[0][0].data.assignedTo).toBe(assignedTo);
      } else {
        expect(prisma.task.update as jest.Mock).not.toHaveBeenCalled();
        expect(res.body.error).toMatch(/task creator or an admin/);
      }
    }
  });
});

describe('POST /api/projects/:id/tasks: assigning to an agent at creation', () => {
  it('a team member creating a task assigns it to an agent (201), as the creator', async () => {
    currentUser = OWNER;

    const res = await request(buildApp())
      .post('/api/projects/project-1/tasks')
      .send({ title: 'for the agent', assignedTo: 'agent-1' });

    expect(res.status).toBe(201);
    const created = (prisma.task.create as jest.Mock).mock.calls[0][0].data;
    expect(created.assignedTo).toBe('agent-1');
    expect(created.createdBy).toBe(OWNER.id);
  });
});
