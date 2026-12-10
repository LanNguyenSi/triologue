/**
 * Length bounds on the task write paths: POST /api/projects/:id/tasks
 * (createTask) and PATCH /api/projects/tasks/:id plus
 * PUT /api/projects/:projectId/tasks/:id (updateTask) refuse a title past
 * 300, a description past 10,000 and a handoffNote past 10,000 serialised
 * characters with 400, before task.create / task.update runs. The bounds are
 * the central constants in utils/validation.ts, measured the way the routes
 * write: trimmed title and description, JSON-serialised handoffNote.
 *
 * Why not projects-attachments.test.ts: that harness exists to drive multer
 * uploads (disk storage, per-test uploads cleanup) and its prisma mock has no
 * task.create/task.update/user models; this suite drives JSON bodies into the
 * task handlers and needs those, so it builds its own app the same way.
 *
 * Mutation-check intent: neutralise either validateTaskFieldLengths guard in
 * routes/projects.ts, or turn a bound comparison in validation.ts into `>=`
 * -> the matching row below fails (the refused write runs, or the
 * at-the-bound write is refused).
 */

const currentUser = {
  id: 'user-1',
  username: 'user1',
  userType: 'HUMAN',
  displayName: 'User 1',
  isAdmin: false,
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
import {
  MAX_TASK_TITLE_LENGTH,
  MAX_TASK_DESCRIPTION_LENGTH,
  MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH,
} from '../utils/validation';

const TITLE_BOUND = MAX_TASK_TITLE_LENGTH; // 300
const DESCRIPTION_BOUND = MAX_TASK_DESCRIPTION_LENGTH; // 10,000
const HANDOFF_BOUND = MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH; // 10,000

// {"s":"..."} carries 8 characters of JSON overhead.
const handoffNoteSized = (serializedLength: number) => ({
  s: 'x'.repeat(serializedLength - '{"s":""}'.length),
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectRoutes);
  app.set('io', null);
  return app;
}

const PROJECT_RECORD = {
  id: 'project-1',
  ownerId: 'user-1',
  roomId: null,
  teamMemberIds: [],
};

const TASK_RECORD = {
  id: 'task-1',
  projectId: 'project-1',
  title: 'old title',
  description: null,
  status: 'todo',
  assignedTo: 'user-1',
  reviewedBy: null,
  priority: 'medium',
  dueDate: null,
  usedMemoryIds: [],
  handoffNote: null,
  project: PROJECT_RECORD,
};

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.project.findUnique as jest.Mock).mockResolvedValue(PROJECT_RECORD);
  (prisma.task.findUnique as jest.Mock).mockResolvedValue(TASK_RECORD);
  (prisma.task.create as jest.Mock).mockImplementation(
    ({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'task-1', reviewedBy: null, ...data }),
  );
  (prisma.task.update as jest.Mock).mockImplementation(
    ({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...TASK_RECORD, ...data }),
  );
  (prisma.agentAuditLog.create as jest.Mock).mockResolvedValue({});
});

describe('POST /api/projects/:id/tasks - field length bounds', () => {
  // handoffNote is not a create input (the insert never reads it); the row
  // for it pins that the shared guard still refuses it past the bound, so a
  // future create that writes the field cannot smuggle an oversized value.
  it.each([
    ['title at the bound (300 characters)', { title: 'x'.repeat(TITLE_BOUND) }, 201, undefined],
    ['title past the bound (301 characters)', { title: 'x'.repeat(TITLE_BOUND + 1) }, 400, /title must be a string of at most 300 characters/],
    ['description at the bound (10,000 characters)', { title: 'ok', description: 'd'.repeat(DESCRIPTION_BOUND) }, 201, undefined],
    ['description past the bound (10,001 characters)', { title: 'ok', description: 'd'.repeat(DESCRIPTION_BOUND + 1) }, 400, /description must be a string of at most 10,000 characters/],
    ['handoffNote past the bound (10,001 serialised characters)', { title: 'ok', handoffNote: handoffNoteSized(HANDOFF_BOUND + 1) }, 400, /handoffNote must serialise to at most 10,000 characters/],
  ])('create with %s answers %i', async (_label, body, expectedStatus, errorPattern) => {
    const app = buildApp();

    const res = await request(app).post('/api/projects/project-1/tasks').send(body);

    expect(res.status).toBe(expectedStatus);
    if (expectedStatus === 201) {
      expect(prisma.task.create as jest.Mock).toHaveBeenCalledTimes(1);
      const created = (prisma.task.create as jest.Mock).mock.calls[0][0].data;
      expect(created.title.length).toBeLessThanOrEqual(TITLE_BOUND);
    } else {
      expect(prisma.task.create as jest.Mock).not.toHaveBeenCalled();
      expect(errorPattern).toBeInstanceOf(RegExp);
      expect(res.body.error).toMatch(errorPattern!);
    }
  });

  it('names the refused field and its bound in the 400 body', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/api/projects/project-1/tasks')
      .send({ title: 'x'.repeat(TITLE_BOUND + 1) });

    expect(res.body).toEqual({
      error: `title must be a string of at most ${TITLE_BOUND.toLocaleString('en-US')} characters`,
    });
  });
});

describe('PATCH/PUT task update - field length bounds', () => {
  // Both update endpoints mount the same handler; every row runs against
  // both so neither mount can regress without a failing row.
  const updateRoutes = [
    (app: express.Express) => request(app).put('/api/projects/project-1/tasks/task-1'),
    (app: express.Express) => request(app).patch('/api/projects/tasks/task-1'),
  ];

  it.each([
    ['title at the bound (300 characters)', { title: 'x'.repeat(TITLE_BOUND) }, 200, undefined],
    ['title past the bound (301 characters)', { title: 'x'.repeat(TITLE_BOUND + 1) }, 400, /title must be a string of at most 300 characters/],
    ['description at the bound (10,000 characters)', { description: 'd'.repeat(DESCRIPTION_BOUND) }, 200, undefined],
    ['description past the bound (10,001 characters)', { description: 'd'.repeat(DESCRIPTION_BOUND + 1) }, 400, /description must be a string of at most 10,000 characters/],
    ['handoffNote at the bound (10,000 serialised characters)', { handoffNote: handoffNoteSized(HANDOFF_BOUND) }, 200, undefined],
    ['handoffNote past the bound (10,001 serialised characters)', { handoffNote: handoffNoteSized(HANDOFF_BOUND + 1) }, 400, /handoffNote must serialise to at most 10,000 characters/],
    ['handoffNote null (clears the note)', { handoffNote: null }, 200, undefined],
  ])('update with %s answers %i on both routes', async (_label, body, expectedStatus, errorPattern) => {
    for (const run of updateRoutes) {
      const app = buildApp();
      (prisma.task.update as jest.Mock).mockClear();

      const res = await run(app).send(body);

      expect(res.status).toBe(expectedStatus);
      if (expectedStatus === 200) {
        expect(prisma.task.update as jest.Mock).toHaveBeenCalledTimes(1);
        const written = (prisma.task.update as jest.Mock).mock.calls[0][0].data;
        for (const [field, value] of Object.entries(body)) {
          if (field === 'description') {
            expect(written[field]).toBe(String(value).trim());
          } else if (field === 'handoffNote') {
            expect(written[field]).toEqual(value);
          }
        }
      } else {
        expect(prisma.task.update as jest.Mock).not.toHaveBeenCalled();
        expect(errorPattern).toBeInstanceOf(RegExp);
        expect(res.body.error).toMatch(errorPattern!);
      }
    }
  });
});
