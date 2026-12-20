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
 *   - parallel first messages of one sender are all stored under one guest and
 *     one room participation: the mock models the unique constraints as P2002
 *     and holds the parallel requests at the lookups, so the race happens in
 *     every run (what Postgres and Prisma really do is checked by
 *     teamsGuestRace.db.test.ts)
 *   - an account stored under the guest name that is not a guest is refused
 *     and never modified
 *   - the tenant warning names the channel and the received tenant id, bounded
 *     and without control characters
 */

import crypto from 'crypto';
import request from '../../__tests__/helpers/loopbackRequest';

type UserRow = { id: string; username: string; [key: string]: unknown };

// The users table behind the prisma mock survives a module reload, as the
// database survives a restart of the server.
const mockUsers: UserRow[] = [];
const mockParticipants: Array<{ userId: string; roomId: string; role: string }> = [];
const mockRoom = { messageCount: 0 };
// The channel mapping table behind the prisma mock; also survives a reload.
const mockMappings: Array<{ teamsChannelId: string; trilogueRoomId: string; teamsTenantId: string }> = [];

// A request that reaches a held lookup waits until `parties` requests are
// there, after it has read: all of them then see the same state and the insert
// race happens in every run. The timeout only keeps a request that never
// arrives from hanging the case.
interface Hold { parties: number; arrived: number; release: () => void; gate: Promise<void>; timer: NodeJS.Timeout }
const mockHolds: Record<string, Hold | undefined> = {};
async function mockPassHold(point: string): Promise<void> {
  const hold = mockHolds[point];
  if (!hold) return;
  hold.arrived += 1;
  if (hold.arrived >= hold.parties) hold.release();
  await hold.gate;
}

const mockUniqueViolation = (target: string[]) =>
  Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target } });

const mockPrisma = {
  teamsChannelMapping: {
    findUnique: jest.fn(async ({ where }: { where: { teamsChannelId: string } }) =>
      mockMappings.find((m) => m.teamsChannelId === where.teamsChannelId) ?? null),
  },
  user: {
    findFirst: jest.fn(async ({ where }: { where: { username: string } }) => {
      const row = mockUsers.find((u) => u.username === where.username);
      // What the select asks for: the id and what tells a guest from another account.
      const found = row ? { id: row.id, userType: row.userType, passwordHash: row.passwordHash ?? null } : null;
      await mockPassHold('guestLookup');
      return found;
    }),
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (mockUsers.some((u) => u.username === data.username)) throw mockUniqueViolation(['username']);
      const row = { ...data, id: `user-${mockUsers.length + 1}` } as UserRow;
      mockUsers.push(row);
      return row;
    }),
  },
  roomParticipant: {
    findUnique: jest.fn(async ({ where }: { where: { userId_roomId: { userId: string; roomId: string } } }) => {
      const { userId, roomId } = where.userId_roomId;
      const found = mockParticipants.find((p) => p.userId === userId && p.roomId === roomId) ?? null;
      await mockPassHold('participationLookup');
      return found;
    }),
    create: jest.fn(async ({ data }: { data: { userId: string; roomId: string; role: string } }) => {
      if (mockParticipants.some((p) => p.userId === data.userId && p.roomId === data.roomId)) {
        throw mockUniqueViolation(['userId', 'roomId']);
      }
      mockParticipants.push({ ...data });
      return {};
    }),
  },
  message: { create: jest.fn() },
  room: {
    update: jest.fn(async ({ data }: { data: { messageCount: { increment: number } } }) => {
      mockRoom.messageCount += data.messageCount.increment;
      return {};
    }),
    findUnique: jest.fn(),
  },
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

// A fresh module load is a restart: the Teams-user cache starts empty, while
// the channel mapping stays in the (mocked) database table, as it does in
// Postgres. The mapping is the stored row for CHANNEL.
function startServer(registeredTenant: string | null = TENANT) {
  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
  const express = require('express');
  const { teamsRoutes } = require('./teamsBot');
  /* eslint-enable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
  mockMappings.length = 0;
  if (registeredTenant !== null) {
    mockMappings.push({ teamsChannelId: CHANNEL, trilogueRoomId: ROOM, teamsTenantId: registeredTenant });
  }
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
const holdAt = (point: string, parties: number) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const timer = setTimeout(release, 3000);
  mockHolds[point] = { parties, arrived: 0, gate, timer, release: () => { clearTimeout(timer); release(); } };
};
const warnings = () => mockLogger.warn.mock.calls.map((c) => String(c[0]));

const originalSecret = process.env.TEAMS_BOT_SECRET;

beforeEach(() => {
  process.env.TEAMS_BOT_SECRET = SECRET;
  mockUsers.length = 0;
  mockParticipants.length = 0;
  mockMappings.length = 0;
  mockRoom.messageCount = 0;
  for (const point of Object.keys(mockHolds)) {
    clearTimeout(mockHolds[point]?.timer);
    delete mockHolds[point];
  }
  jest.clearAllMocks();
  mockPrisma.message.create.mockResolvedValue({ id: 'msg-1' });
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

  const LONG_TENANT = `${'f'.repeat(500)}-tail`;
  it.each([
    ['a different tenant', 'cccccccc-0000-1111-2222-dddddddddddd', 'received tenant id "cccccccc-0000-1111-2222-dddddddddddd"'],
    ['a different tenant with surrounding whitespace', '  cccccccc-0000  ', 'received tenant id "cccccccc-0000"'],
    ['no tenant in the activity', undefined, 'the activity carried no tenant id'],
    ['an empty tenant', '', 'the activity carried no tenant id'],
    ['a blank tenant', '   ', 'the activity carried no tenant id'],
    ['a tenant that is not a string', 12345, 'a tenant id of type number'],
  ])('names the channel and the received tenant in the warning for %s', async (_label, tenant, expected) => {
    await post(startServer(), activity({ tenant }));

    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`Teams channel ${CHANNEL}`);
    expect(logged[0]).toContain(expected);
    expect(logged[0]).not.toContain(TEXT);
    expect(logged[0]).not.toContain('Tester');
    expect(logged[0]).not.toContain(SECRET);
  });

  it.each([
    ['a line break', 'aaaa\nSECOND-LINE', 'aaaa?SECOND-LINE'],
    ['a carriage return and a tab', 'bbbb\r\tnext', 'bbbb??next'],
    ['an escape character and a NUL', 'cc\u001b[31mcc\u0000', 'cc?[31mcc?'],
    ['a Unicode line separator and a bidi override', 'dd\u2028dd\u202Edd', 'dd?dd?dd'],
    ['a line break inside whitespace', ' \n eeee \n ', 'eeee'],
  ])('keeps control characters out of the received tenant in the warning: %s', async (_label, tenant, shown) => {
    await post(startServer(), activity({ tenant }));

    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`received tenant id "${shown}"`);
    // eslint-disable-next-line no-control-regex
    expect(logged[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/);
  });

  it('cuts a very long received tenant in the warning', async () => {
    await post(startServer(), activity({ tenant: LONG_TENANT }));

    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`received tenant id "${'f'.repeat(64)}..."`);
    expect(logged[0]).not.toContain('f'.repeat(65));
    expect(logged[0].length).toBeLessThan(300);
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

describe('Teams webhook: parallel first messages of one sender', () => {
  const SENDER = 'teams-racer-1';
  const PARALLEL = 4;
  const guestRow = (over: Record<string, unknown> = {}): UserRow => ({
    id: 'existing-guest',
    username: sha256Username(SENDER),
    userType: 'HUMAN',
    passwordHash: null,
    canTriggerAI: false,
    ...over,
  });
  const postParallel = (app: unknown, count = PARALLEL) =>
    Promise.all(Array.from({ length: count }, () => post(app, activity({ senderId: SENDER }))));

  it('stores every message under one guest when the sender is unknown to all of them', async () => {
    holdAt('guestLookup', PARALLEL);

    const responses = await postParallel(startServer());

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL).fill(200));
    expect(mockUsers).toHaveLength(1);
    expect(mockPrisma.message.create).toHaveBeenCalledTimes(PARALLEL);
    expect(storedSenders()).toEqual(Array(PARALLEL).fill(mockUsers[0].id));
    expect(mockParticipants).toEqual([{ userId: mockUsers[0].id, roomId: ROOM, role: 'MEMBER' }]);
    expect(mockRoom.messageCount).toBe(PARALLEL);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('stores every message once under the existing guest who is not in the room yet', async () => {
    mockUsers.push(guestRow());
    holdAt('participationLookup', PARALLEL);

    const responses = await postParallel(startServer());

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL).fill(200));
    expect(mockUsers).toHaveLength(1);
    expect(storedSenders()).toEqual(Array(PARALLEL).fill('existing-guest'));
    expect(mockParticipants).toEqual([{ userId: 'existing-guest', roomId: ROOM, role: 'MEMBER' }]);
    expect(mockRoom.messageCount).toBe(PARALLEL);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  // After the race the sender has one stored guest: later messages are stored
  // under it, in the running server and after a restart.
  it.each([
    ['in the running server', false],
    ['after a restart', true],
  ])('stores a later message under the guest that won the race, %s', async (_label, restart) => {
    holdAt('guestLookup', PARALLEL);
    const app = startServer();
    await postParallel(app);
    delete mockHolds.guestLookup;

    const res = await post(restart ? startServer() : app, activity({ senderId: SENDER }));

    expect(res.status).toBe(200);
    expect(mockUsers).toHaveLength(1);
    expect(storedSenders()).toEqual(Array(PARALLEL + 1).fill(mockUsers[0].id));
    expect(mockRoom.messageCount).toBe(PARALLEL + 1);
  });

  // Anything but the unique violation of the expected constraint is not a lost
  // race: nothing is stored and the webhook logs it.
  it.each([
    [
      'the guest insert fails for another reason',
      () => mockPrisma.user.create.mockRejectedValueOnce(new Error('connection lost')),
      'connection lost',
    ],
    [
      'the guest insert violates another unique constraint',
      () => mockPrisma.user.create.mockRejectedValueOnce(mockUniqueViolation(['email'])),
      'Unique constraint failed',
    ],
    [
      'the guest insert loses a race but no guest is found afterwards',
      () => mockPrisma.user.create.mockRejectedValueOnce(mockUniqueViolation(['username'])),
      'no row was found',
    ],
    [
      'the participation insert fails for another reason',
      () => mockPrisma.roomParticipant.create.mockRejectedValueOnce(new Error('connection lost')),
      'connection lost',
    ],
    [
      'the participation insert violates another unique constraint',
      () => mockPrisma.roomParticipant.create.mockRejectedValueOnce(mockUniqueViolation(['id'])),
      'Unique constraint failed',
    ],
    [
      'the participation insert loses a race but no participation is found afterwards',
      () => mockPrisma.roomParticipant.create.mockRejectedValueOnce(mockUniqueViolation(['userId', 'roomId'])),
      'Unique constraint failed',
    ],
    // The row that would make an error look like a lost race is there, but
    // the error is not the unique violation of the expected constraint.
    [
      'the guest insert fails for another reason although a guest exists',
      () => mockPrisma.user.create.mockImplementationOnce(async () => {
        mockUsers.push(guestRow());
        throw new Error('connection lost');
      }),
      'connection lost',
    ],
    [
      'the guest insert fails with another error code on the username',
      () => mockPrisma.user.create.mockImplementationOnce(async () => {
        mockUsers.push(guestRow());
        throw Object.assign(new Error('foreign key failed'), { code: 'P2003', meta: { target: ['username'] } });
      }),
      'foreign key failed',
    ],
    [
      'the guest insert violates another unique constraint although a guest exists',
      () => mockPrisma.user.create.mockImplementationOnce(async () => {
        mockUsers.push(guestRow());
        throw mockUniqueViolation(['email']);
      }),
      'Unique constraint failed',
    ],
    [
      'the participation insert fails for another reason although a participation exists',
      () => mockPrisma.roomParticipant.create.mockImplementationOnce(async () => {
        mockParticipants.push({ userId: 'user-1', roomId: ROOM, role: 'MEMBER' });
        throw new Error('connection lost');
      }),
      'connection lost',
    ],
    [
      'the participation insert fails with another error code on the pair',
      () => mockPrisma.roomParticipant.create.mockImplementationOnce(async () => {
        mockParticipants.push({ userId: 'user-1', roomId: ROOM, role: 'MEMBER' });
        throw Object.assign(new Error('foreign key failed'), { code: 'P2003', meta: { target: ['userId', 'roomId'] } });
      }),
      'foreign key failed',
    ],
    [
      'the participation insert violates a unique constraint on the user alone although a participation exists',
      () => mockPrisma.roomParticipant.create.mockImplementationOnce(async () => {
        mockParticipants.push({ userId: 'user-1', roomId: ROOM, role: 'MEMBER' });
        throw mockUniqueViolation(['userId']);
      }),
      'Unique constraint failed',
    ],
    [
      'the guest insert violates a unique constraint on the username and one more field',
      () => mockPrisma.user.create.mockImplementationOnce(async () => {
        mockUsers.push(guestRow());
        throw mockUniqueViolation(['username', 'email']);
      }),
      'Unique constraint failed',
    ],
    [
      'the guest insert reports the violated constraint as a string',
      () => mockPrisma.user.create.mockImplementationOnce(async () => {
        mockUsers.push(guestRow());
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: 'users_username_key' } });
      }),
      'Unique constraint failed',
    ],
    [
      'the participation insert violates a unique constraint on the pair and one more field',
      () => mockPrisma.roomParticipant.create.mockImplementationOnce(async () => {
        mockParticipants.push({ userId: 'user-1', roomId: ROOM, role: 'MEMBER' });
        throw mockUniqueViolation(['userId', 'roomId', 'role']);
      }),
      'Unique constraint failed',
    ],
    [
      'the participation insert violates a unique pair that shares only the user',
      () => mockPrisma.roomParticipant.create.mockImplementationOnce(async () => {
        mockParticipants.push({ userId: 'user-1', roomId: ROOM, role: 'MEMBER' });
        throw mockUniqueViolation(['userId', 'role']);
      }),
      'Unique constraint failed',
    ],
  ])('stores nothing and logs the error when %s', async (_label, fail, logged) => {
    fail();

    const res = await post(startServer(), activity({ senderId: SENDER }));

    expect(res.status).toBe(200);
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
    expect(mockPrisma.room.update).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    expect(String(mockLogger.error.mock.calls[0][1])).toContain(logged);
  });

  it('creates the guest on the next message after a failed creation', async () => {
    mockPrisma.user.create.mockRejectedValueOnce(new Error('connection lost'));
    const app = startServer();

    await post(app, activity({ senderId: SENDER }));
    const res = await post(app, activity({ senderId: SENDER }));

    expect(res.status).toBe(200);
    expect(mockUsers).toHaveLength(1);
    expect(storedSenders()).toEqual([mockUsers[0].id]);
  });
});

describe('Teams webhook: an account that holds the guest name', () => {
  const SENDER = 'teams-squatter-1';
  const squatter = (over: Record<string, unknown>): UserRow => ({
    id: 'squatter',
    username: sha256Username(SENDER),
    displayName: 'Existing account',
    userType: 'HUMAN',
    passwordHash: null,
    canTriggerAI: true,
    ...over,
  });

  it.each([
    ['an AI account', { userType: 'AI' }],
    ['a human account with a password hash', { passwordHash: '$2a$12$abcdefghijklmnopqrstuv' }],
    ['an AI account with a password hash', { userType: 'AI', passwordHash: 'x' }],
  ])('refuses the message with a warning and writes nothing when it is %s', async (_label, over) => {
    const row = squatter(over);
    mockUsers.push({ ...row });
    const app = startServer();

    const first = await post(app, activity({ senderId: SENDER }));
    const second = await post(app, activity({ senderId: SENDER }));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
    expect(mockUsers).toEqual([row]);
    expect(mockParticipants).toHaveLength(0);
    const logged = warnings();
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('is not a guest account');
    expect(logged[0]).toContain(CHANNEL);
    expect(logged[0]).not.toContain(TEXT);
    expect(logged[0]).not.toContain(sha256Username(SENDER));
  });

  it('refuses the message when the account that won the guest insert race is not a guest', async () => {
    const row = squatter({ userType: 'AI' });
    // The account appears between the first lookup and the insert.
    mockPrisma.user.findFirst.mockImplementationOnce(async () => null);
    mockPrisma.user.create.mockImplementationOnce(async () => {
      mockUsers.push({ ...row });
      throw mockUniqueViolation(['username']);
    });

    const res = await post(startServer(), activity({ senderId: SENDER }));

    expect(res.status).toBe(200);
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
    expect(mockPrisma.roomParticipant.create).not.toHaveBeenCalled();
    expect(mockUsers).toEqual([row]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('is not a guest account');
  });
});
