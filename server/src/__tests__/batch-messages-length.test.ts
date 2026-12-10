/**
 * Route-level tests for the message-content bound of POST /api/batch/messages
 * (routes/batch.ts). The bound is the message create schema
 * (utils/validation.ts), checked per message before any query: a non-string
 * content or one past 10,000 characters gets a per-message result error with
 * the schema's own message, and the other messages of the batch are still
 * processed.
 *
 * Fully mocked (no DB): isolated Express app with only batchRoutes mounted,
 * prisma mocked, authenticate mocked (pattern of
 * batch-dashboard-online-users.test.ts). Runs without RUN_DB_TESTS.
 *
 * The same file pins the daily mention quota of the batch path (the shared
 * helper services/mentionQuota.ts is driven through the route): a message over
 * the limit is refused on its own, every message with a billable mention costs
 * a credit, only HUMAN senders are billed, and a warning-threshold hit shows
 * as `mentionWarning` in the response.
 *
 * Mutation-check intent:
 *   - Neutralise the contentErrors check in routes/batch.ts -> the refused
 *     content would reach the membership/insert path: the "refused before the
 *     membership query" test would get 'Not a member' (or a create call)
 *     instead of the schema message, and the mixed-batch test would call
 *     message.create for the too-long message.
 */

// Mutated by the mention-quota table (non-HUMAN sender); beforeEach resets it.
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
    roomParticipant: { findMany: jest.fn(), findUnique: jest.fn() },
    project: { findMany: jest.fn() },
    message: { create: jest.fn() },
    task: { findMany: jest.fn() },
    agentToken: { findMany: jest.fn() },
  },
}));

jest.mock('../plugins/manager', () => ({
  pluginManager: { emit: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock('../services/mentionLimiter', () => ({
  getMentionBudget: jest.fn(),
  consumeMention: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { batchRoutes } from '../routes/batch';
import { consumeMention } from '../services/mentionLimiter';

const prismaMock = prisma as unknown as {
  roomParticipant: { findMany: jest.Mock };
  project: { findMany: jest.Mock };
  message: { create: jest.Mock };
  agentToken: { findMany: jest.Mock };
};

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/batch', batchRoutes);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.project.findMany.mockResolvedValue([]);
  prismaMock.agentToken.findMany.mockResolvedValue([]);
  currentUser.userType = 'HUMAN';
  (consumeMention as jest.Mock).mockResolvedValue({ allowed: true, current: 1, limit: 15, needsWarning: false });
  prismaMock.message.create.mockImplementation(
    async ({ data }: { data: { roomId: string; content: string } }) => ({
      id: `msg-${data.roomId}`,
      content: data.content,
      roomId: data.roomId,
      senderId: currentUser.id,
      messageType: 'TEXT',
      sender: currentUser,
      reactions: [],
      attachments: [],
    }),
  );
});

describe('POST /api/batch/messages: per-message content bound', () => {
  it('refuses a too-long message among valid ones; the others are still sent', async () => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([{ roomId: 'room-1' }]);
    const tooLong = 'x'.repeat(10001);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [
        { roomId: 'room-1', content: 'first ok' },
        { roomId: 'room-1', content: tooLong },
        { roomId: 'room-1', content: 'also ok' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { roomId: 'room-1', messageId: 'msg-room-1', ok: true },
      { roomId: 'room-1', error: 'Message cannot exceed 10,000 characters' },
      { roomId: 'room-1', messageId: 'msg-room-1', ok: true },
    ]);
    expect(prismaMock.message.create).toHaveBeenCalledTimes(2);
    const createdContents = prismaMock.message.create.mock.calls.map(
      (call: [{ data: { content: string } }]) => call[0].data.content,
    );
    expect(createdContents).toEqual(['first ok', 'also ok']);
  });

  it('refuses with the schema message before the membership query runs on it', async () => {
    // Membership is empty: a refused content that skipped the bound would
    // answer 'Not a member' (or nothing) here instead of the schema message.
    prismaMock.roomParticipant.findMany.mockResolvedValue([]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'x'.repeat(10001) }],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { roomId: 'room-1', error: 'Message cannot exceed 10,000 characters' },
    ]);
    expect(prismaMock.roomParticipant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ roomId: { in: ['room-1'] } }),
      }),
    );
    expect(prismaMock.message.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a number', 42, /must be a string/],
    ['null', null, /must be a string/],
    ['an empty string', '', /^Message cannot be empty$/],
    ['a whitespace-only string', '   ', /^Message cannot be empty$/],
  ])('refuses %s with the schema message and writes nothing', async (_label, content, messagePattern) => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([{ roomId: 'room-1' }]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content }],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].roomId).toBe('room-1');
    expect(res.body.results[0].error).toEqual(expect.stringMatching(messagePattern));
    expect(prismaMock.message.create).not.toHaveBeenCalled();
  });

  it('accepts content at the bound (10000 characters)', async () => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([{ roomId: 'room-1' }]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'x'.repeat(10000) }],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { roomId: 'room-1', messageId: 'msg-room-1', ok: true },
    ]);
    expect(prismaMock.message.create).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/batch/messages: daily mention quota', () => {
  const HELPER = [{ mentionKey: 'helper', createdById: 'someone-else', quotaExempt: false, agentUser: { username: 'helper-agent' } }];
  const consume = consumeMention as jest.Mock;

  beforeEach(() => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([{ roomId: 'room-1' }]);
    prismaMock.agentToken.findMany.mockResolvedValue(HELPER);
  });

  it('refuses the message over the limit, stores and sends nothing for it, and the others still go out', async () => {
    consume
      .mockResolvedValueOnce({ allowed: true, current: 14, limit: 15, needsWarning: false })
      .mockResolvedValueOnce({ allowed: false, current: 15, limit: 15, needsWarning: false });
    const emit = jest.fn();
    const app = buildApp();
    app.set('io', { to: () => ({ emit }) });

    const res = await request(app).post('/api/batch/messages').send({
      messages: [
        { roomId: 'room-1', content: 'hey @helper one' },
        { roomId: 'room-1', content: 'hey @helper two' },
        { roomId: 'room-1', content: 'no mention here' },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { roomId: 'room-1', messageId: 'msg-room-1', ok: true },
      { roomId: 'room-1', error: 'Daily mention limit reached (15/15). Resets at midnight UTC.' },
      { roomId: 'room-1', messageId: 'msg-room-1', ok: true },
    ]);
    expect(prismaMock.message.create.mock.calls.map((c: [{ data: { content: string } }]) => c[0].data.content)).toEqual([
      'hey @helper one',
      'no mention here',
    ]);
    expect(emit).toHaveBeenCalledTimes(2);
    // Each message with a billable mention cost one credit: two, not one per batch.
    expect(consume).toHaveBeenCalledTimes(2);
    // The credit is charged to the sender, not to a room or another user.
    expect(consume).toHaveBeenNthCalledWith(1, 'user-1');
    expect(consume).toHaveBeenNthCalledWith(2, 'user-1');
    expect(res.body.mentionWarning).toBeUndefined();
  });

  it('answers with mentionWarning when a message reaches the warning threshold', async () => {
    consume.mockResolvedValueOnce({ allowed: true, current: 12, limit: 15, needsWarning: true });

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'hey @helper' }],
    });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([{ roomId: 'room-1', messageId: 'msg-room-1', ok: true }]);
    expect(res.body.mentionWarning).toEqual({ current: 12, limit: 15, remaining: 3 });
  });

  it.each([
    ['an AI agent sender', 'AI_AGENT'],
    ['a system sender', 'SYSTEM'],
  ])('bills nobody but humans: %s is not charged', async (_label, userType) => {
    currentUser.userType = userType;

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'hey @helper' }],
    });

    expect(res.body.results).toEqual([{ roomId: 'room-1', messageId: 'msg-room-1', ok: true }]);
    expect(consume).not.toHaveBeenCalled();
  });

  // A roster behind a findMany that honours the where clause the helper sends
  // (active flags and the room the agent sits in), so who counts as billable
  // is decided by the filter and not by the mock.
  type RosterAgent = {
    mentionKey: string;
    createdById: string;
    quotaExempt: boolean;
    agentUser: { username: string };
    isActive: boolean;
    status: string;
    rooms: string[];
  };
  const agent = (over: Partial<RosterAgent> = {}): RosterAgent => ({
    mentionKey: 'helper',
    createdById: 'someone-else',
    quotaExempt: false,
    agentUser: { username: 'helper-agent' },
    isActive: true,
    status: 'active',
    rooms: ['room-1'],
    ...over,
  });
  function useRoster(roster: RosterAgent[]) {
    prismaMock.agentToken.findMany.mockImplementation(
      async ({ where }: { where: { isActive: boolean; status: string; agentUser: { participations: { some: { roomId: string } } } } }) =>
        roster.filter(
          (a) =>
            a.isActive === where.isActive &&
            a.status === where.status &&
            a.rooms.includes(where.agentUser.participations.some.roomId),
        ),
    );
  }

  it.each([
    ['an active agent in the room', agent(), 1],
    ['an inactive agent', agent({ isActive: false }), 0],
    ['an agent outside the room', agent({ rooms: ['room-2'] }), 0],
  ])('bills a mention of %s only when it is active and in the room', async (_label, rosterAgent, credits) => {
    useRoster([rosterAgent]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'hey @helper' }],
    });

    expect(res.body.results).toEqual([{ roomId: 'room-1', messageId: 'msg-room-1', ok: true }]);
    expect(consume).toHaveBeenCalledTimes(credits);
  });

  it('checks each message against the agents of its own room', async () => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([{ roomId: 'room-1' }, { roomId: 'room-2' }]);
    useRoster([agent({ rooms: ['room-2'] })]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [
        { roomId: 'room-1', content: 'hey @helper' },
        { roomId: 'room-2', content: 'hey @helper' },
      ],
    });

    expect(res.body.results.map((r: { ok?: boolean }) => r.ok)).toEqual([true, true]);
    // Only the message to the room the agent sits in costs a credit.
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('a message refused for another reason (not a member) costs no credit', async () => {
    prismaMock.roomParticipant.findMany.mockResolvedValue([]);

    const res = await request(buildApp()).post('/api/batch/messages').send({
      messages: [{ roomId: 'room-1', content: 'hey @helper' }],
    });

    expect(res.body.results).toEqual([{ roomId: 'room-1', error: 'Not a member' }]);
    expect(consume).not.toHaveBeenCalled();
  });
});
