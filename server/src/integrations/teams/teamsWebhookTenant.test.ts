/**
 * Tenant and guest identity tests for the Teams webhook.
 *
 * Driven through POST /api/teams/webhook with the real teamsSync and
 * teamsMapping modules; only prisma (the outer boundary) and the logger are
 * mocked, so the rules live in production code and not in the test. The other
 * Teams suites mock one half each (teamsBot.test.ts mocks teamsSync,
 * teamsSync.test.ts mocks teamsMapping), which cannot prove a rule that spans
 * both, hence this file.
 *
 *   - an activity is stored only when its tenant is the one registered for its
 *     channel (case and surrounding whitespace ignored); otherwise the answer
 *     is still 200 and nothing is written
 *   - an activity without a sender id writes nothing
 *   - the guest account is named from the whole Teams user id, is created
 *     without the AI flag and without a password, and is found again after a
 *     restart (a fresh module load: empty in-memory cache)
 *   - an account with the old 12-character name is never adopted
 */

import crypto from 'crypto';
import request from '../../__tests__/helpers/loopbackRequest';

type UserRow = { id: string; username: string; [key: string]: unknown };

// The users table behind the prisma mock survives a module reload, as the
// database survives a restart of the server.
const mockUsers: UserRow[] = [];

const mockPrisma = {
  user: {
    findFirst: jest.fn(async ({ where }: { where: { username: string } }) => {
      const row = mockUsers.find((u) => u.username === where.username);
      return row ? { id: row.id } : null;
    }),
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const row = { ...data, id: `user-${mockUsers.length + 1}` } as UserRow;
      mockUsers.push(row);
      return row;
    }),
  },
  roomParticipant: { findUnique: jest.fn(), create: jest.fn() },
  message: { create: jest.fn() },
  room: { update: jest.fn(), findUnique: jest.fn() },
};

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('../../lib/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../utils/logger', () => ({ logger: mockLogger }));

const SECRET = 'tenant-test-secret';
const CHANNEL = 'channel-1';
const ROOM = 'room-1';
const TENANT = 'AAAAAAAA-0000-1111-2222-bbbbbbbbbbbb';
const TEXT = 'SENTINEL-MESSAGE-TEXT';

const sha256Username = (teamsUserId: string) =>
  `teams_${crypto.createHash('sha256').update(teamsUserId, 'utf8').digest('hex')}`;

// A fresh module load is a restart: the channel mappings and the Teams-user
// cache are module-level maps and start empty.
function startServer(registeredTenant: string | null = TENANT) {
  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
  const express = require('express');
  const { teamsRoutes } = require('./teamsBot');
  const { registerChannelMapping } = require('./teamsMapping');
  /* eslint-enable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
  if (registeredTenant !== null) registerChannelMapping(CHANNEL, ROOM, registeredTenant);
  const app = express();
  app.use(express.json());
  app.use('/api/teams', teamsRoutes);
  return app;
}

function activity(opts: { senderId?: unknown; tenant?: unknown; channel?: string } = {}) {
  const { senderId = 'teams-user-1', channel = CHANNEL } = opts;
  // `tenant: undefined` means the activity carries no tenant at all.
  const tenant = 'tenant' in opts ? opts.tenant : TENANT;
  return {
    type: 'message',
    text: `<at>bot</at> ${TEXT}`,
    entities: [{ type: 'mention', text: '<at>bot</at>' }],
    from: senderId === null ? { name: 'Tester' } : { id: senderId, name: 'Tester' },
    channelData: { channel: { id: channel }, ...(tenant === undefined ? {} : { tenant: { id: tenant } }) },
  };
}

async function post(app: unknown, body: unknown) {
  return request(app as never)
    .post('/api/teams/webhook')
    .set('Authorization', `Bearer ${SECRET}`)
    .send(body as object);
}

const writes = () => [
  mockPrisma.user.create,
  mockPrisma.roomParticipant.create,
  mockPrisma.message.create,
  mockPrisma.room.update,
];
const storedSenders = () => mockPrisma.message.create.mock.calls.map((c) => c[0].data.senderId);
const warnings = () => mockLogger.warn.mock.calls.map((c) => String(c[0]));

const originalSecret = process.env.TEAMS_BOT_SECRET;

beforeEach(() => {
  process.env.TEAMS_BOT_SECRET = SECRET;
  mockUsers.length = 0;
  jest.clearAllMocks();
  mockPrisma.roomParticipant.findUnique.mockResolvedValue(null);
  mockPrisma.roomParticipant.create.mockResolvedValue({});
  mockPrisma.message.create.mockResolvedValue({ id: 'msg-1' });
  mockPrisma.room.update.mockResolvedValue({});
});

afterAll(() => {
  if (originalSecret === undefined) delete process.env.TEAMS_BOT_SECRET;
  else process.env.TEAMS_BOT_SECRET = originalSecret;
});

describe('Teams webhook: tenant of the channel mapping', () => {
  it.each([
    ['a different tenant', { tenant: 'cccccccc-0000-1111-2222-dddddddddddd' }],
    ['no tenant in the activity', { tenant: undefined }],
    ['an empty tenant', { tenant: '' }],
    ['a blank tenant', { tenant: '   ' }],
    ['a tenant that is not a string', { tenant: 12345 }],
  ])('answers 200 and writes nothing for %s', async (_label, opts) => {
    const res = await post(startServer(), activity(opts));

    expect(res.status).toBe(200);
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('does not match the tenant registered');
    expect(logged[0]).not.toContain('No mapping');
    expect(logged[0]).not.toContain(TEXT);
  });

  it('refuses an activity with a registered tenant that is empty', async () => {
    const res = await post(startServer('  '), activity({ tenant: '  ' }));

    expect(res.status).toBe(200);
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
  });

  it('logs an unmapped channel differently from a tenant mismatch', async () => {
    const res = await post(startServer(), activity({ channel: 'other-channel' }));

    expect(res.status).toBe(200);
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('No mapping');
  });

  it.each([
    ['the exact tenant', TENANT, TENANT],
    ['the received tenant in another letter case', TENANT, TENANT.toLowerCase()],
    ['the registered tenant in another letter case', TENANT.toLowerCase(), TENANT.toUpperCase()],
    ['the received tenant with surrounding whitespace', TENANT, `  ${TENANT}\n`],
    ['the registered tenant with surrounding whitespace', ` ${TENANT} `, TENANT],
  ])('stores the message for %s', async (_label, registered, received) => {
    const res = await post(startServer(registered), activity({ tenant: received }));

    expect(res.status).toBe(200);
    expect(mockPrisma.message.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.message.create.mock.calls[0][0].data).toMatchObject({ content: TEXT, roomId: ROOM });
    expect(mockPrisma.room.update).toHaveBeenCalledTimes(1);
    expect(warnings()).toHaveLength(0);
  });
});

describe('Teams webhook: sender id', () => {
  it.each([
    ['absent', null],
    ['empty', ''],
    ['blank', '   '],
    ['not a string', 12345],
  ])('writes nothing and warns when the sender id is %s', async (_label, senderId) => {
    const res = await post(startServer(), activity({ senderId }));

    expect(res.status).toBe(200);
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('no sender id');
    expect(logged[0]).not.toContain(TEXT);
  });
});

describe('Teams webhook: guest accounts', () => {
  const SHARED_PREFIX = '29:1AbCdEfGhIj';

  it('names a guest from the whole Teams id and stores it without the AI flag and without a password', async () => {
    const id = `${SHARED_PREFIX}-tail:with/odd chars`;

    const res = await post(startServer(), activity({ senderId: id }));

    expect(res.status).toBe(200);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
    const data = mockPrisma.user.create.mock.calls[0][0].data;
    expect(data.username).toBe(sha256Username(id));
    expect(data.username).toMatch(/^teams_[0-9a-f]{64}$/);
    expect(data.username).toHaveLength(70);
    expect(data).toMatchObject({ userType: 'HUMAN', canTriggerAI: false, isActive: true });
    expect(data).not.toHaveProperty('password');
    expect(data).not.toHaveProperty('passwordHash');
  });

  const SENDER_PAIRS: Array<[string, string, string]> = [
    ['ids that share the first 12 characters', `${SHARED_PREFIX}-one`, `${SHARED_PREFIX}-two`],
    ['an id that is the first 12 characters of the next one', SHARED_PREFIX.slice(0, 12), `${SHARED_PREFIX}-one`],
    ['ids that differ only in letter case', 'Abc-user', 'abc-user'],
    ['ids that differ only in letter case, lower case first', 'abc-user', 'Abc-user'],
    ['ids that differ only in surrounding whitespace', 'abc-user', ' abc-user '],
  ];

  // Each pair runs in one running server (the in-memory user cache is warm for
  // the first sender when the second one writes) and across a restart (empty
  // cache, the accounts come from the database).
  it.each(
    SENDER_PAIRS.flatMap(([label, first, second]) => [
      [`${label}, in one running server`, false, first, second],
      [`${label}, across a restart`, true, first, second],
    ]) as Array<[string, boolean, string, string]>,
  )('keeps two accounts for %s', async (_label, restart, first, second) => {
    const app = startServer();
    await post(app, activity({ senderId: first }));
    await post(restart ? startServer() : app, activity({ senderId: second }));

    expect(mockUsers.map((u) => u.username)).toEqual([sha256Username(first), sha256Username(second)]);
    expect(mockUsers).toHaveLength(2);
    const senders = storedSenders();
    expect(senders).toEqual([mockUsers[0].id, mockUsers[1].id]);
    expect(senders[0]).not.toBe(senders[1]);
  });

  it('gives the same sender the same account again after a restart', async () => {
    const id = `${SHARED_PREFIX}-one`;

    await post(startServer(), activity({ senderId: id }));
    await post(startServer(), activity({ senderId: id }));

    expect(mockUsers).toHaveLength(1);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
    const [first, second] = storedSenders();
    expect(first).toBe(mockUsers[0].id);
    expect(second).toBe(first);
  });

  it('never adopts an account that carries the old 12-character name', async () => {
    const id = `${SHARED_PREFIX}-one`;
    const legacy: UserRow = {
      id: 'legacy-user',
      username: `teams_${id.slice(0, 12)}`,
      canTriggerAI: true,
      displayName: 'Old guest',
    };
    mockUsers.push({ ...legacy });

    const res = await post(startServer(), activity({ senderId: id }));

    expect(res.status).toBe(200);
    expect(storedSenders()).toHaveLength(1);
    expect(storedSenders()[0]).not.toBe('legacy-user');
    expect(mockUsers).toHaveLength(2);
    expect(mockUsers[0]).toEqual(legacy);
    expect(mockUsers[1].username).toBe(sha256Username(id));
    expect(mockUsers[1].canTriggerAI).toBe(false);
  });
});
