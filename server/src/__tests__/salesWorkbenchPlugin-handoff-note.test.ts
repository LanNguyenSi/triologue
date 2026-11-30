/**
 * Note bound tests for the sales-workbench /handoff route
 * (src/plugins/builtin/salesWorkbenchPlugin.ts).
 *
 * The optional `note` body field is caller text that reaches
 * Message.content (as the "Hinweis:" line) and the message's
 * `aiContext.note`, so it is cut to the same 2000-character bound the
 * /memory route applies to its note, surrogate-safe:
 *
 *   - a note of at most 2000 characters is kept whole in both places
 *   - a longer note is cut to 2000 in both places
 *   - a surrogate pair straddling the cut is dropped whole, so neither the
 *     content nor the aiContext holds a lone surrogate; a pair that ends
 *     exactly at the cut is kept whole at the exact bound
 *   - an absent or blank note keeps the base behaviour (aiContext.note null,
 *     no "Hinweis:" line)
 *
 * Mutation-check intent: remove the cut and the 2001 test stores 2001
 * characters; remove the surrogate guard and the emoji test stores a lone
 * surrogate.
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

jest.mock('../plugins/security', () => ({
  requirePluginCapabilities: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    project: { findUnique: jest.fn() },
    projectPluginLink: { findUnique: jest.fn(), upsert: jest.fn() },
    roomParticipant: { findUnique: jest.fn() },
    pluginTaskSync: { findMany: jest.fn() },
    user: { findUnique: jest.fn() },
    message: { create: jest.fn() },
  },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { hasLoneSurrogate } from '../utils/validation';
import { salesWorkbenchPlugin } from '../plugins/builtin/salesWorkbenchPlugin';

const prismaMock = prisma as unknown as {
  project: { findUnique: jest.Mock };
  projectPluginLink: { findUnique: jest.Mock; upsert: jest.Mock };
  roomParticipant: { findUnique: jest.Mock };
  pluginTaskSync: { findMany: jest.Mock };
  user: { findUnique: jest.Mock };
  message: { create: jest.Mock };
};

const PROJECT_RECORD = {
  id: 'project-1',
  name: 'Project One',
  status: 'active',
  ownerId: 'user-1',
  teamMemberIds: [],
  roomId: 'room-1',
  projectContext: null,
};

// Literal on purpose: importing the plugin's constant would let a changed
// bound shift the test's own inputs and hide the change.
const NOTE_LIMIT = 2000;

function buildApp() {
  const { basePath, router } = salesWorkbenchPlugin.registerRoutes!(
    {} as Parameters<NonNullable<typeof salesWorkbenchPlugin.registerRoutes>>[0],
  )[0];
  const app = express();
  app.use(express.json());
  app.use(basePath, router);
  return app;
}

const postHandoff = (body: Record<string, unknown>) =>
  request(buildApp())
    .post('/api/plugin-modules/sales-workbench/handoff')
    .send(body);

const createdMessage = () => prismaMock.message.create.mock.calls[0][0].data as {
  content: string;
  aiContext: { note: string | null };
};

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.project.findUnique.mockResolvedValue(PROJECT_RECORD);
  prismaMock.projectPluginLink.findUnique.mockResolvedValue({ id: 'link-1' });
  prismaMock.roomParticipant.findUnique.mockResolvedValue({ userId: 'user-1' });
  prismaMock.pluginTaskSync.findMany.mockResolvedValue([]);
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.message.create.mockImplementation(({ data }: { data: unknown }) =>
    Promise.resolve({ id: 'msg-1', ...(data as object) }),
  );
});

describe('POST /handoff (sales-workbench): note bound', () => {
  it('keeps a note of exactly 2,000 characters whole in the content and the aiContext', async () => {
    const note = 'n'.repeat(NOTE_LIMIT);

    const res = await postHandoff({ projectId: 'project-1', note });

    expect(res.status).toBe(201);
    const { content, aiContext } = createdMessage();
    expect(aiContext.note).toBe(note);
    expect(content).toContain(note);
  });

  it('cuts a note of 2,001 characters to 2,000 in the content and the aiContext', async () => {
    // Mutation target: remove the cut → the aiContext note is 2,001 long.
    const note = `${'n'.repeat(NOTE_LIMIT)}x`;

    const res = await postHandoff({ projectId: 'project-1', note });

    expect(res.status).toBe(201);
    const { content, aiContext } = createdMessage();
    expect(aiContext.note).toHaveLength(NOTE_LIMIT);
    expect(content).toContain('n'.repeat(NOTE_LIMIT));
    expect(content).not.toContain('n'.repeat(NOTE_LIMIT + 1));
    expect(content.length).toBeLessThanOrEqual(10000);
  });

  it('never splits a surrogate pair straddling the note cut', async () => {
    const note = `${'m'.repeat(NOTE_LIMIT - 1)}\u{1F600}${'p'.repeat(10)}`;

    const res = await postHandoff({ projectId: 'project-1', note });

    expect(res.status).toBe(201);
    const { content, aiContext } = createdMessage();
    expect(hasLoneSurrogate(aiContext.note as string)).toBe(false);
    expect((aiContext.note as string).length).toBeLessThanOrEqual(NOTE_LIMIT);
    expect(hasLoneSurrogate(content)).toBe(false);
  });

  it('keeps a surrogate pair that ends exactly at the note cut whole at the exact bound', async () => {
    // The pair occupies note units CUT-2 and CUT-1, so the head slice(0, CUT)
    // ends on the low surrogate of a complete pair: the guard must not back
    // off, and the stored note is exactly the bound long.
    const note = `${'m'.repeat(NOTE_LIMIT - 2)}\u{1F600}${'p'.repeat(10)}`;

    const res = await postHandoff({ projectId: 'project-1', note });

    expect(res.status).toBe(201);
    const { aiContext } = createdMessage();
    expect(aiContext.note).toBe(`${'m'.repeat(NOTE_LIMIT - 2)}\u{1F600}`);
    expect((aiContext.note as string).length).toBe(NOTE_LIMIT);
    expect(hasLoneSurrogate(aiContext.note as string)).toBe(false);
  });

  it('stores no note for an absent or blank note, as at the base', async () => {
    const absent = await postHandoff({ projectId: 'project-1' });
    expect(absent.status).toBe(201);
    let data = createdMessage();
    expect(data.aiContext.note).toBeNull();
    expect(data.content).not.toContain('Hinweis:');

    prismaMock.message.create.mockClear();
    const blank = await postHandoff({ projectId: 'project-1', note: '   ' });
    expect(blank.status).toBe(201);
    data = createdMessage();
    expect(data.aiContext.note).toBeNull();
    expect(data.content).not.toContain('Hinweis:');
  });
});
