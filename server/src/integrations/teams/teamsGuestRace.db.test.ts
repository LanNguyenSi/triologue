/**
 * Real-database check of the Teams channel mappings and of parallel first
 * Teams messages. The mocked suite
 * (teamsWebhookTenant.test.ts) models the unique constraints as an error with
 * code P2002 and a target; only Postgres and Prisma show that the error really
 * has that shape and that the winner's row is visible to the loser. It lives in
 * its own file because the other Teams suites mock prisma at module level.
 *
 * Skipped unless RUN_DB_TESTS is set (CI runs it against its postgres service,
 * serially on one database). The mapping cases go through the admin routes and
 * the room deletion route with real authentication, and treat a fresh module
 * load as a restart of the server: the mapping must come back from the
 * database. The parallel requests are held after their guest
 * and participation lookups until all have read, so every one of them tries to
 * insert and the race happens in every run.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import request from '../../__tests__/helpers/loopbackRequest';

const dbTestsEnabled =
  process.env.RUN_DB_TESTS === '1' || process.env.RUN_DB_TESTS === 'true';
const describeOrSkip = dbTestsEnabled ? describe : describe.skip;

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('../../utils/logger', () => ({ logger: mockLogger }));

const prisma = new PrismaClient();

const SECRET = 'teams-db-race-secret';
const CHANNEL = 'teams-db-race-channel';
const TENANT = 'dddddddd-0000-1111-2222-eeeeeeeeeeee';
const ROOM_NAME = 'teams guest race room';
const SENDERS = ['teams-db-race-sender-1', 'teams-db-race-sender-2'];
const MAPPING_CHANNEL_PREFIX = 'teams-db-race-';
const ADMIN_NAME = 'teams-db-race-admin';
const PLAIN_NAME = 'teams-db-race-plain';
const PARALLEL = 6;

const usernameOf = (teamsUserId: string) =>
  `teams_${crypto.createHash('sha256').update(teamsUserId, 'utf8').digest('hex')}`;

// While `hold` is set, the guest lookup and the participation lookup wait
// (after they have read) until `parties` of them arrived.
interface Hold { parties: number; arrived: number; release: () => void; gate: Promise<void>; timer: NodeJS.Timeout }
const holds: { guest?: Hold; participation?: Hold } = {};
function armHold(point: 'guest' | 'participation', parties: number): void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const timer = setTimeout(release, 5000);
  holds[point] = { parties, arrived: 0, gate, timer, release: () => { clearTimeout(timer); release(); } };
}
async function pass(point: 'guest' | 'participation'): Promise<void> {
  const hold = holds[point];
  if (!hold) return;
  hold.arrived += 1;
  if (hold.arrived >= hold.parties) hold.release();
  await hold.gate;
}
const seamClient = prisma.$extends({
  query: {
    user: {
      async findFirst({ args, query }) {
        const result = await query(args);
        await pass('guest');
        return result;
      },
    },
    roomParticipant: {
      async findUnique({ args, query }) {
        const result = await query(args);
        await pass('participation');
        return result;
      },
    },
  },
});

let roomId: string;
let adminToken: string;
let plainToken: string;

// A fresh module load is a restart: the Teams-user cache starts empty and
// nothing of the mapping survives except what the database holds.
function startServer(): express.Express {
  jest.resetModules();
  let teamsRoutes: express.Router | undefined;
  let roomsRoutes: express.Router | undefined;
  /* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */
  jest.isolateModules(() => {
    teamsRoutes = require('./teamsBot').teamsRoutes;
    roomsRoutes = require('../../routes/rooms').roomRoutes;
  });
  /* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */
  const app = express();
  app.use(express.json());
  app.use('/api/teams', teamsRoutes!);
  app.use('/api/rooms', roomsRoutes!);
  return app;
}

const mapChannel = () =>
  prisma.teamsChannelMapping.create({ data: { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT } });

const signToken = (userId: string) => jwt.sign({ userId }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const asAdmin = (r: import("supertest").Test) => r.set('Authorization', `Bearer ${adminToken}`);
const register = (app: express.Express, body: Record<string, unknown>) =>
  asAdmin(request(app).post('/api/teams/mappings')).send(body);
const webhook = (app: express.Express) =>
  request(app).post('/api/teams/webhook').set('Authorization', `Bearer ${SECRET}`).send(activity(SENDERS[0]));

const activity = (senderId: string) => ({
  type: 'message',
  text: '<at>bot</at> hello from teams',
  entities: [{ type: 'mention', text: '<at>bot</at>' }],
  from: { id: senderId, name: 'Racer' },
  channelData: { channel: { id: CHANNEL }, tenant: { id: TENANT } },
});

const postParallel = (app: express.Express, senderId: string) =>
  Promise.all(
    Array.from({ length: PARALLEL }, () =>
      request(app).post('/api/teams/webhook').set('Authorization', `Bearer ${SECRET}`).send(activity(senderId)),
    ),
  );

async function cleanup() {
  const rooms = await prisma.room.findMany({ where: { name: ROOM_NAME }, select: { id: true } });
  const roomIds = rooms.map((r) => r.id);
  const users = await prisma.user.findMany({
    where: { username: { in: SENDERS.map(usernameOf) } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  await prisma.teamsChannelMapping.deleteMany({
    where: { OR: [{ teamsChannelId: { startsWith: MAPPING_CHANNEL_PREFIX } }, { trilogueRoomId: { in: roomIds } }] },
  });
  await prisma.message.deleteMany({ where: { OR: [{ roomId: { in: roomIds } }, { senderId: { in: userIds } }] } });
  await prisma.roomParticipant.deleteMany({ where: { OR: [{ roomId: { in: roomIds } }, { userId: { in: userIds } }] } });
  await prisma.room.deleteMany({ where: { id: { in: roomIds } } });
  await prisma.user.deleteMany({ where: { OR: [{ id: { in: userIds } }, { username: { in: [ADMIN_NAME, PLAIN_NAME] } }] } });
}

describeOrSkip('Teams webhook: parallel first messages against Postgres', () => {
  const originalSecret = process.env.TEAMS_BOT_SECRET;

  beforeEach(async () => {
    process.env.TEAMS_BOT_SECRET = SECRET;
    // lib/prisma.ts reuses globalThis.prisma, so the routes run on this
    // file's client (with the lookup holds) and open no pool of their own.
    (globalThis as { prisma?: unknown }).prisma = seamClient;
    await cleanup();
    roomId = (await prisma.room.create({ data: { name: ROOM_NAME } })).id;
    const admin = await prisma.user.create({
      data: { username: ADMIN_NAME, displayName: 'Admin', userType: 'HUMAN', isAdmin: true },
    });
    const plain = await prisma.user.create({ data: { username: PLAIN_NAME, displayName: 'Plain', userType: 'HUMAN' } });
    adminToken = signToken(admin.id);
    plainToken = signToken(plain.id);
  });

  afterEach(() => {
    for (const key of ['guest', 'participation'] as const) {
      clearTimeout(holds[key]?.timer);
      delete holds[key];
    }
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
    if (originalSecret === undefined) delete process.env.TEAMS_BOT_SECRET;
    else process.env.TEAMS_BOT_SECRET = originalSecret;
  });

  it('stores every message under one guest and one participation for an unknown sender', async () => {
    await mapChannel();
    armHold('guest', PARALLEL);
    armHold('participation', PARALLEL);

    const responses = await postParallel(startServer(), SENDERS[0]);

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL).fill(200));
    const guests = await prisma.user.findMany({ where: { username: usernameOf(SENDERS[0]) } });
    expect(guests).toHaveLength(1);
    const messages = await prisma.message.findMany({ where: { roomId } });
    expect(messages).toHaveLength(PARALLEL);
    expect(new Set(messages.map((m) => m.senderId))).toEqual(new Set([guests[0].id]));
    expect(await prisma.roomParticipant.count({ where: { roomId, userId: guests[0].id } })).toBe(1);
    expect((await prisma.room.findUnique({ where: { id: roomId } }))!.messageCount).toBe(PARALLEL);
  }, 60_000);

  it('stores every message under one participation for a guest who is not in the room yet', async () => {
    const guest = await prisma.user.create({
      data: { username: usernameOf(SENDERS[1]), displayName: 'Known guest', userType: 'HUMAN', isActive: true, canTriggerAI: false },
    });
    await mapChannel();
    armHold('participation', PARALLEL);

    const responses = await postParallel(startServer(), SENDERS[1]);

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL).fill(200));
    expect(await prisma.user.count({ where: { username: usernameOf(SENDERS[1]) } })).toBe(1);
    const messages = await prisma.message.findMany({ where: { roomId } });
    expect(messages).toHaveLength(PARALLEL);
    expect(new Set(messages.map((m) => m.senderId))).toEqual(new Set([guest.id]));
    expect(await prisma.roomParticipant.count({ where: { roomId, userId: guest.id } })).toBe(1);
    expect((await prisma.room.findUnique({ where: { id: roomId } }))!.messageCount).toBe(PARALLEL);
  }, 60_000);
  it('keeps a registered mapping across a restart: it is listed and routes messages', async () => {
    const created = await register(startServer(), { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT });
    expect(created.status).toBe(201);

    const restarted = startServer();
    const listed = await asAdmin(request(restarted).get('/api/teams/mappings'));
    expect(listed.status).toBe(200);
    expect(listed.body.items).toEqual([{ teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT }]);
    expect((await webhook(restarted)).status).toBe(200);
    expect(await prisma.message.count({ where: { roomId } })).toBe(1);

    // Channel ids are case-sensitive: the same id in other case is another channel.
    const otherCase = { ...activity(SENDERS[0]), channelData: { channel: { id: CHANNEL.toUpperCase() }, tenant: { id: TENANT } } };
    const res = await request(restarted).post('/api/teams/webhook').set('Authorization', `Bearer ${SECRET}`).send(otherCase);
    expect(res.status).toBe(200);
    expect(await prisma.message.count({ where: { roomId } })).toBe(1);

    // A mapping that changes while the server runs takes effect at once: the
    // activity carries the old tenant and is refused, nothing is served from
    // an earlier read.
    expect((await register(restarted, { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: 'changed-tenant' })).status).toBe(201);
    expect((await webhook(restarted)).status).toBe(200);
    expect(await prisma.message.count({ where: { roomId } })).toBe(1);
  }, 60_000);

  it('answers the documented contract of the three admin routes', async () => {
    const app = startServer();
    const full = { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT };

    const created = await register(app, full);
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ success: true, mapping: full });
    const second = { teamsChannelId: `${CHANNEL}-second`, trilogueRoomId: roomId, teamsTenantId: TENANT };
    expect((await register(app, second)).status).toBe(201);
    for (const missing of ['teamsChannelId', 'trilogueRoomId', 'teamsTenantId']) {
      const res = await register(app, { ...full, [missing]: '  ' });
      expect(res.status).toBe(400);
    }
    expect((await register(app, { ...full, trilogueRoomId: 'no-such-room' })).status).toBe(404);

    const listed = await asAdmin(request(app).get('/api/teams/mappings'));
    expect(listed.body).toEqual({ items: [full, second] });

    expect((await asAdmin(request(app).delete(`/api/teams/mappings/${CHANNEL}`))).status).toBe(200);
    expect((await asAdmin(request(app).delete(`/api/teams/mappings/${CHANNEL}`))).status).toBe(404);
    // Only the named channel is removed.
    expect((await asAdmin(request(app).get('/api/teams/mappings'))).body).toEqual({ items: [second] });
  }, 60_000);

  it.each([
    ['GET', 'get', '/api/teams/mappings'],
    ['POST', 'post', '/api/teams/mappings'],
    ['DELETE', 'delete', `/api/teams/mappings/${CHANNEL}`],
  ] as const)('keeps %s of the mappings admin-only', async (_label, method, path) => {
    await mapChannel();
    const app = startServer();
    const body = { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: 'other-tenant' };

    const anonymous = await request(app)[method](path).send(body);
    const plain = await request(app)[method](path).set('Authorization', `Bearer ${plainToken}`).send(body);

    expect(anonymous.status).toBe(401);
    expect(plain.status).toBe(403);
    expect(await prisma.teamsChannelMapping.findMany({ where: { teamsChannelId: CHANNEL } })).toEqual([
      { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT },
    ]);
  }, 60_000);

  it('replaces the room and tenant of a channel that is registered again', async () => {
    const app = startServer();
    const otherRoom = await prisma.room.create({ data: { name: ROOM_NAME } });

    expect((await register(app, { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT })).status).toBe(201);
    expect((await register(app, { teamsChannelId: CHANNEL, trilogueRoomId: otherRoom.id, teamsTenantId: 'second-tenant' })).status).toBe(201);

    expect(await prisma.teamsChannelMapping.findMany({ where: { teamsChannelId: CHANNEL } })).toEqual([
      { teamsChannelId: CHANNEL, trilogueRoomId: otherRoom.id, teamsTenantId: 'second-tenant' },
    ]);
  }, 60_000);

  it('answers 201 to parallel registrations of one channel and keeps one request as a whole', async () => {
    const app = startServer();
    const rooms = await Promise.all(
      Array.from({ length: PARALLEL }, () => prisma.room.create({ data: { name: ROOM_NAME } })),
    );
    const bodies = rooms.map((room, i) => ({ teamsChannelId: CHANNEL, trilogueRoomId: room.id, teamsTenantId: `tenant-${i}` }));

    const responses = await Promise.all(bodies.map((body) => register(app, body)));

    expect(responses.map((r) => r.status)).toEqual(Array(PARALLEL).fill(201));
    const rows = await prisma.teamsChannelMapping.findMany({ where: { teamsChannelId: CHANNEL } });
    expect(rows).toHaveLength(1);
    expect(bodies).toContainEqual(rows[0]);
  }, 60_000);

  it('drops the mappings of a deleted room and then treats the channel as unmapped', async () => {
    await mapChannel();
    const app = startServer();
    // The mapping is used once before the room goes away.
    expect((await webhook(app)).status).toBe(200);
    expect(await prisma.message.count({ where: { roomId } })).toBe(1);
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();

    const deleted = await asAdmin(request(app).delete(`/api/rooms/${roomId}`));

    expect(deleted.status).toBe(200);
    expect(await prisma.teamsChannelMapping.count({ where: { teamsChannelId: CHANNEL } })).toBe(0);
    expect((await webhook(app)).status).toBe(200);
    // Treated as unmapped (the existing warning), not routed to the gone room.
    expect(mockLogger.warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining('No mapping')]);
    expect(mockLogger.error).not.toHaveBeenCalled();
  }, 60_000);

  it.each([
    ['GET', 'get', '/api/teams/mappings', 'teamsChannelMapping', 'findMany'],
    ['POST (room lookup)', 'post', '/api/teams/mappings', 'room', 'findUnique'],
    ['POST (upsert)', 'post', '/api/teams/mappings', 'teamsChannelMapping', 'upsert'],
    ['DELETE', 'delete', `/api/teams/mappings/${CHANNEL}`, 'teamsChannelMapping', 'deleteMany'],
  ] as const)('answers 500 without the error text when the database fails on %s', async (_label, method, path, model, op) => {
    const app = startServer();
    mockLogger.error.mockClear();
    const client = (globalThis as { prisma?: Record<string, Record<string, unknown>> }).prisma!;
    const spy = jest.spyOn(client[model] as Record<string, never>, op as never).mockRejectedValue(new Error('SENTINEL-DB-FAILURE') as never);

    const res = await asAdmin(request(app)[method](path)).send({ teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT });
    spy.mockRestore();

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toContain('SENTINEL-DB-FAILURE');
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('answers 404 and not 500 when the room disappears between the check and the write', async () => {
    const app = startServer();
    // The room exists for the check and is gone for the write.
    const client = (globalThis as { prisma?: typeof seamClient }).prisma!;
    const realFind = client.room.findUnique.bind(client.room);
    const spy = jest.spyOn(client.room, 'findUnique').mockImplementation(((args: never) => {
      const result = realFind(args);
      return result.then(async (found: unknown) => {
        await prisma.room.delete({ where: { id: roomId } });
        return found;
      });
    }) as never);

    const res = await register(app, { teamsChannelId: CHANNEL, trilogueRoomId: roomId, teamsTenantId: TENANT });
    spy.mockRestore();

    expect(res.status).toBe(404);
    expect(await prisma.teamsChannelMapping.count({ where: { teamsChannelId: CHANNEL } })).toBe(0);
  }, 60_000);
});
