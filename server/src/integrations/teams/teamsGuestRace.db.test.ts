/**
 * Real-database check of parallel first Teams messages. The mocked suite
 * (teamsWebhookTenant.test.ts) models the unique constraints as an error with
 * code P2002 and a target; only Postgres and Prisma show that the error really
 * has that shape and that the winner's row is visible to the loser. It lives in
 * its own file because the other Teams suites mock prisma at module level.
 *
 * Skipped unless RUN_DB_TESTS is set (CI runs it against its postgres service,
 * serially on one database). The parallel requests are held after their guest
 * and participation lookups until all have read, so every one of them tries to
 * insert and the race happens in every run.
 */
import crypto from 'crypto';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import request from '../../__tests__/helpers/loopbackRequest';

const dbTestsEnabled =
  process.env.RUN_DB_TESTS === '1' || process.env.RUN_DB_TESTS === 'true';
const describeOrSkip = dbTestsEnabled ? describe : describe.skip;

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const prisma = new PrismaClient();

const SECRET = 'teams-db-race-secret';
const CHANNEL = 'teams-db-race-channel';
const TENANT = 'dddddddd-0000-1111-2222-eeeeeeeeeeee';
const ROOM_NAME = 'teams guest race room';
const SENDERS = ['teams-db-race-sender-1', 'teams-db-race-sender-2'];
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

// A fresh module load is a restart: the Teams-user cache starts empty.
function startServer(): express.Express {
  jest.resetModules();
  let teamsRoutes: express.Router | undefined;
  /* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */
  jest.isolateModules(() => {
    teamsRoutes = require('./teamsBot').teamsRoutes;
    require('./teamsMapping').registerChannelMapping(CHANNEL, roomId, TENANT);
  });
  /* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires */
  const app = express();
  app.use(express.json());
  app.use('/api/teams', teamsRoutes!);
  return app;
}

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
  await prisma.message.deleteMany({ where: { OR: [{ roomId: { in: roomIds } }, { senderId: { in: userIds } }] } });
  await prisma.roomParticipant.deleteMany({ where: { OR: [{ roomId: { in: roomIds } }, { userId: { in: userIds } }] } });
  await prisma.room.deleteMany({ where: { id: { in: roomIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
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
});
