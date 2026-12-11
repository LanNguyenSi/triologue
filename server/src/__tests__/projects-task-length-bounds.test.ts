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
 * at-the-bound write is refused). The padded rows catch a bound that measures
 * a different value than the one stored (raw measured against trimmed write,
 * or the reverse: the stored length no longer equals the measured bound); the
 * array/number rows catch a guard that skips a non-string the route still
 * coerces with String() and stores unmeasured.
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

// handoffNote is not a create input (the insert never reads it); the row for
// it pins that the shared guard still refuses it past the bound, so a future
// create that writes the field cannot smuggle an oversized value. `stored`
// states the exact length every present free-text field must have in the data
// the route hands to prisma, so a bound that measures another value than the
// one written (blanks included) fails here.
type LengthCase = {
  label: string;
  body: Record<string, unknown>;
  status: number;
  error?: RegExp;
  stored?: Record<string, number>;
  written?: Record<string, unknown>;
};

describe('POST /api/projects/:id/tasks - field length bounds', () => {
  const cases: LengthCase[] = [
    { label: 'title at the bound (300 characters)', body: { title: 'x'.repeat(TITLE_BOUND) }, status: 201, stored: { title: TITLE_BOUND } },
    { label: 'title past the bound (301 characters)', body: { title: 'x'.repeat(TITLE_BOUND + 1) }, status: 400, error: /title must be a string of at most 300 characters/ },
    { label: 'title padded past the bound (300 characters then 10 blanks)', body: { title: `${'x'.repeat(TITLE_BOUND)}${' '.repeat(10)}` }, status: 201, stored: { title: TITLE_BOUND } },
    { label: 'title padded past the bound (301 characters then 10 blanks)', body: { title: `${'x'.repeat(TITLE_BOUND + 1)}${' '.repeat(10)}` }, status: 400, error: /title must be a string of at most 300 characters/ },
    { label: 'description at the bound (10,000 characters)', body: { title: 'ok', description: 'd'.repeat(DESCRIPTION_BOUND) }, status: 201, stored: { description: DESCRIPTION_BOUND } },
    { label: 'description past the bound (10,001 characters)', body: { title: 'ok', description: 'd'.repeat(DESCRIPTION_BOUND + 1) }, status: 400, error: /description must be a string of at most 10,000 characters/ },
    { label: 'description padded past the bound (10,000 characters then 10,000 blanks)', body: { title: 'ok', description: `${'d'.repeat(DESCRIPTION_BOUND)}${' '.repeat(DESCRIPTION_BOUND)}` }, status: 201, stored: { description: DESCRIPTION_BOUND } },
    { label: 'description padded past the bound (10,001 characters then 10 blanks)', body: { title: 'ok', description: `${'d'.repeat(DESCRIPTION_BOUND + 1)}${' '.repeat(10)}` }, status: 400, error: /description must be a string of at most 10,000 characters/ },
    { label: 'handoffNote past the bound (10,001 serialised characters)', body: { title: 'ok', handoffNote: handoffNoteSized(HANDOFF_BOUND + 1) }, status: 400, error: /handoffNote must serialise to at most 10,000 characters/ },
    { label: 'title null', body: { title: null }, status: 400, error: /title required/ },
    { label: 'title as a number', body: { title: 5 }, status: 400, error: /title must be a string/ },
    { label: 'title as an object', body: { title: { a: 1 } }, status: 400, error: /title must be a string/ },
    { label: 'description as a number', body: { title: 'ok', description: 5 }, status: 400, error: /description must be a string/ },
    { label: 'description as an array', body: { title: 'ok', description: ['d'] }, status: 400, error: /description must be a string/ },
  ];

  it.each(cases)('create with $label answers $status', async ({ body, status, error, stored }) => {
    const app = buildApp();

    const res = await request(app).post('/api/projects/project-1/tasks').send(body);

    expect(res.status).toBe(status);
    if (status === 201) {
      expect(prisma.task.create as jest.Mock).toHaveBeenCalledTimes(1);
      const created = (prisma.task.create as jest.Mock).mock.calls[0][0].data;
      for (const [field, length] of Object.entries(stored ?? {})) {
        expect((created[field] as string).length).toBe(length);
      }
    } else {
      expect(prisma.task.create as jest.Mock).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(RegExp);
      expect(res.body.error).toMatch(error!);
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
  // both so neither mount can regress without a failing row. The array and
  // number rows carry a value past the bound in a form the handler used to
  // coerce with String() without measuring it, so they answer 400 and write
  // nothing.
  const updateRoutes = [
    (app: express.Express) => request(app).put('/api/projects/project-1/tasks/task-1'),
    (app: express.Express) => request(app).patch('/api/projects/tasks/task-1'),
  ];

  const cases: LengthCase[] = [
    { label: 'title at the bound (300 characters)', body: { title: 'x'.repeat(TITLE_BOUND) }, status: 200, stored: { title: TITLE_BOUND } },
    { label: 'title past the bound (301 characters)', body: { title: 'x'.repeat(TITLE_BOUND + 1) }, status: 400, error: /title must be a string of at most 300 characters/ },
    { label: 'title padded past the bound (300 characters then 10 blanks)', body: { title: `${'x'.repeat(TITLE_BOUND)}${' '.repeat(10)}` }, status: 200, stored: { title: TITLE_BOUND } },
    { label: 'title padded past the bound (301 characters then 10 blanks)', body: { title: `${'x'.repeat(TITLE_BOUND + 1)}${' '.repeat(10)}` }, status: 400, error: /title must be a string of at most 300 characters/ },
    { label: 'title as a one-element array of 50,000 characters', body: { title: ['x'.repeat(50000)] }, status: 400, error: /title must be a string/ },
    { label: 'title as a number', body: { title: 5 }, status: 400, error: /title must be a string/ },
    { label: 'title null', body: { title: null }, status: 400, error: /title required/ },
    { label: 'title of only blanks', body: { title: '   ' }, status: 400, error: /title required/ },
    { label: 'title empty', body: { title: '' }, status: 400, error: /title required/ },
    { label: 'title of blanks next to a description', body: { title: ' \t ', description: 'kept out' }, status: 400, error: /title required/ },
    { label: 'description alone (title left unchanged)', body: { description: 'only this' }, status: 200, stored: { description: 9 } },
    { label: 'description null (clears the description)', body: { description: null }, status: 200, written: { description: null } },
    { label: 'description at the bound (10,000 characters)', body: { description: 'd'.repeat(DESCRIPTION_BOUND) }, status: 200, stored: { description: DESCRIPTION_BOUND } },
    { label: 'description past the bound (10,001 characters)', body: { description: 'd'.repeat(DESCRIPTION_BOUND + 1) }, status: 400, error: /description must be a string of at most 10,000 characters/ },
    { label: 'description padded past the bound (10,000 characters then 5,000 blanks)', body: { description: `${'d'.repeat(DESCRIPTION_BOUND)}${' '.repeat(5000)}` }, status: 200, stored: { description: DESCRIPTION_BOUND } },
    { label: 'description padded past the bound (10,001 characters then 10 blanks)', body: { description: `${'d'.repeat(DESCRIPTION_BOUND + 1)}${' '.repeat(10)}` }, status: 400, error: /description must be a string of at most 10,000 characters/ },
    { label: 'description as a one-element array of 50,000 characters', body: { description: ['d'.repeat(50000)] }, status: 400, error: /description must be a string/ },
    { label: 'description as a number', body: { description: 5 }, status: 400, error: /description must be a string/ },
    { label: 'handoffNote at the bound (10,000 serialised characters)', body: { handoffNote: handoffNoteSized(HANDOFF_BOUND) }, status: 200 },
    { label: 'handoffNote past the bound (10,001 serialised characters)', body: { handoffNote: handoffNoteSized(HANDOFF_BOUND + 1) }, status: 400, error: /handoffNote must serialise to at most 10,000 characters/ },
    { label: 'handoffNote null (clears the note)', body: { handoffNote: null }, status: 200 },
  ];

  it.each(cases)('update with $label answers $status on both routes', async ({ body, status, error, stored, written: expectedWritten }) => {
    for (const run of updateRoutes) {
      const app = buildApp();
      (prisma.task.update as jest.Mock).mockClear();

      const res = await run(app).send(body);

      expect(res.status).toBe(status);
      if (status === 200) {
        expect(prisma.task.update as jest.Mock).toHaveBeenCalledTimes(1);
        const written = (prisma.task.update as jest.Mock).mock.calls[0][0].data;
        for (const [field, value] of Object.entries(body)) {
          if (expectedWritten && field in expectedWritten) {
            expect(written[field]).toBe(expectedWritten[field]);
          } else if (field === 'title' || field === 'description') {
            expect(written[field]).toBe(String(value).trim());
          } else if (field === 'handoffNote') {
            expect(written[field]).toEqual(value);
          }
        }
        // An absent title leaves the stored title unchanged.
        if (!('title' in body)) expect(written).not.toHaveProperty('title');
        for (const [field, length] of Object.entries(stored ?? {})) {
          expect((written[field] as string).length).toBe(length);
        }
      } else {
        expect(prisma.task.update as jest.Mock).not.toHaveBeenCalled();
        expect(error).toBeInstanceOf(RegExp);
        expect(res.body.error).toMatch(error!);
      }
    }
  });
});
