/**
 * DB-backed checks of the agent routes against real rows, gated on
 * RUN_DB_TESTS=1 (needs a migrated Postgres). The seam below forces
 * interleavings through a $extends hook, as projectTeam.db.test.ts does.
 * PATCH /api/agents/:id isActive:true: a revoked row stays disabled and keeps
 * its metadata, and a revoke between the route's status read and its write
 * gives 409.
 * PATCH /api/agents/:id against concurrent writers: suspend and enable end in
 * the last writer's state, the warning event follows the stored change, and
 * a creator account delete does not deadlock with a metadata write.
 * PATCH /:id/activate against DELETE /:id: a deleted agent is not revived
 * whatever the interleaving, and a failed delete leaves the user untouched.
 * New file because no DB-backed test of the agent routes existed; the
 * overlap tests live here because they need the same seam and fixtures.
 */

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import express from 'express';
import request from './helpers/loopbackRequest';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// One-shot callback that runs right after the route's first agentToken read.
let afterAgentRead: (() => Promise<void>) | null = null;
// One-shot callback that runs right before the next agentToken write.
let beforeTokenUpdate: (() => Promise<void>) | null = null;
// One-shot: the next roomParticipant.deleteMany fails.
let failParticipantDelete = false;
const seamClient = prisma.$extends({
  query: {
    roomParticipant: {
      async deleteMany({ args, query }) {
        if (failParticipantDelete) {
          failParticipantDelete = false;
          throw new Error('forced failure');
        }
        return query(args);
      },
    },
    agentToken: {
      async update({ args, query }) {
        const hook = beforeTokenUpdate;
        beforeTokenUpdate = null;
        await hook?.();
        return query(args);
      },
      async findUnique({ args, query }) {
        const result = await query(args);
        const hook = afterAgentRead;
        afterAgentRead = null;
        await hook?.();
        return result;
      },
    },
  },
});

const warnings: Array<{ type: string; roomId: string }> = [];

function loadApp(): express.Express {
  (globalThis as { prisma?: unknown }).prisma = seamClient;
  // A plain require, not jest.isolateModules: the account delete route builds
  // SQL with Prisma.join, which an isolated second copy of the Prisma runtime
  // would not recognise against this file's client.
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- the routes must import the seam client
  const agents = require('../routes/agents').agentRoutes as express.Router;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- same seam client
  const auth = require('../routes/auth').authRoutes as express.Router;
  const app = express();
  app.use(express.json());
  app.set('io', {
    to: (roomId: string) => ({
      emit: (_event: string, payload: { type: string }) =>
        warnings.push({ type: payload.type, roomId }),
    }),
  });
  app.use('/api/agents', agents);
  app.use('/api/auth', auth);
  return app;
}

const dbTestsEnabled =
  process.env.RUN_DB_TESTS === '1' || process.env.RUN_DB_TESTS === 'true';
const describeOrSkip = dbTestsEnabled ? describe : describe.skip;

const suffix = crypto.randomBytes(4).toString('hex');
const userIds: string[] = [];

afterAll(async () => {
  await prisma.$disconnect();
});

describeOrSkip('PATCH /api/agents/:id isActive:true (database)', () => {
  let adminJwt: string;
  let adminId: string;
  let app: express.Express;

  async function makeAgent(label: string, status: string, isActive: boolean) {
    const user = await prisma.user.create({
      data: {
        username: `apd-${label}-${suffix}`,
        displayName: label,
        userType: 'AI_AGENT',
      },
    });
    userIds.push(user.id);
    return prisma.agentToken.create({
      data: {
        token: `byoa_apd_${label}_${suffix}`,
        name: `Apd${label}${suffix}`,
        mentionKey: `apd${label}${suffix}`,
        userId: user.id,
        createdById: adminId,
        status,
        isActive,
        description: 'old',
      },
    });
  }

  beforeAll(async () => {
    app = loadApp();
    const admin = await prisma.user.create({
      data: {
        username: `apd-admin-${suffix}`,
        displayName: 'admin',
        userType: 'HUMAN',
        isAdmin: true,
      },
    });
    adminId = admin.id;
    userIds.push(admin.id);
    adminJwt = jwt.sign({ userId: admin.id }, process.env.JWT_SECRET!, {
      expiresIn: '1h',
    });
  });

  afterAll(async () => {
    await prisma.agentToken.deleteMany({ where: { createdById: adminId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const patch = (id: string, body: Record<string, unknown>) =>
    request(app)
      .patch(`/api/agents/${id}`)
      .set('Authorization', `Bearer ${adminJwt}`)
      .send(body);

  it('a revoked row answers 409 and keeps isActive and its metadata', async () => {
    const agent = await makeAgent('revoked', 'revoked', false);

    const res = await patch(agent.id, { isActive: true, description: 'new' });

    expect(res.status).toBe(409);
    const row = await prisma.agentToken.findUniqueOrThrow({ where: { id: agent.id } });
    expect(row).toMatchObject({ status: 'revoked', isActive: false, description: 'old' });
  });

  it('an unknown id answers 404', async () => {
    const res = await patch(`missing-${suffix}`, { isActive: true });
    expect(res.status).toBe(404);
  });

  it('a revoke between the status read and the write gives 409 and keeps the metadata', async () => {
    const agent = await makeAgent('race', 'active', false);
    afterAgentRead = async () => {
      await prisma.agentToken.update({
        where: { id: agent.id },
        data: { status: 'revoked', isActive: false },
      });
    };

    const res = await patch(agent.id, {
      isActive: true,
      description: 'new',
      webhookUrl: 'https://new.example/hook',
    });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('status is revoked');
    const row = await prisma.agentToken.findUniqueOrThrow({ where: { id: agent.id } });
    expect(row).toMatchObject({
      status: 'revoked',
      isActive: false,
      description: 'old',
      webhookUrl: null,
    });
  });
});

describeOrSkip('agent routes with overlapping writers (database)', () => {
  let adminJwt: string;
  let adminId: string;
  let app: express.Express;
  let n = 0;

  async function makeAgent(status: string, isActive: boolean, createdById?: string) {
    const label = `ov${n++}`;
    const user = await prisma.user.create({
      data: {
        username: `${label}-${suffix}`,
        displayName: label,
        userType: 'AI_AGENT',
        isActive,
      },
    });
    userIds.push(user.id);
    return prisma.agentToken.create({
      data: {
        token: `byoa_${label}_${suffix}`,
        name: `Ov${label}${suffix}`,
        mentionKey: `${label}${suffix}`,
        userId: user.id,
        createdById: createdById ?? adminId,
        status,
        isActive,
      },
    });
  }

  const roomIds: string[] = [];
  async function joinRoom(userId: string) {
    const room = await prisma.room.create({ data: { name: `ov-room-${n++}-${suffix}` } });
    roomIds.push(room.id);
    await prisma.roomParticipant.create({ data: { userId, roomId: room.id } });
    return room.id;
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const call = (method: 'patch' | 'delete', path: string, body: object = {}) =>
    request(app)[method](`/api/agents/${path}`)
      .set('Authorization', `Bearer ${adminJwt}`)
      .send(body);
  const activate = (id: string, action = 'activate') =>
    call('patch', `${id}/activate`, { action });
  const remove = (id: string) => call('delete', id);
  const patch = (id: string, body: object) => call('patch', id, body);

  async function state(agent: { id: string; userId: string }) {
    const token = await prisma.agentToken.findUniqueOrThrow({ where: { id: agent.id } });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: agent.userId } });
    return {
      status: token.status,
      tokenActive: token.isActive,
      isDeleted: user.isDeleted,
      userActive: user.isActive,
    };
  }

  const deletedState = {
    status: 'revoked',
    tokenActive: false,
    isDeleted: true,
    userActive: false,
  };

  beforeAll(async () => {
    app = loadApp();
    const admin = await prisma.user.create({
      data: {
        username: `ov-admin-${suffix}`,
        displayName: 'admin',
        userType: 'HUMAN',
        isAdmin: true,
      },
    });
    adminId = admin.id;
    userIds.push(admin.id);
    adminJwt = jwt.sign({ userId: admin.id }, process.env.JWT_SECRET!, {
      expiresIn: '1h',
    });
  });

  afterAll(async () => {
    await prisma.agentToken.deleteMany({ where: { createdById: { in: [adminId, ...userIds] } } });
    await prisma.room.deleteMany({ where: { id: { in: roomIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  beforeEach(() => {
    warnings.length = 0;
  });

  it.each([['activate'], ['reject']])(
    '%s after a finished delete answers 404 and revives nothing',
    async (action) => {
      const agent = await makeAgent('pending', false);
      expect((await remove(agent.id)).status).toBe(200);

      const res = await activate(agent.id, action);

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Agent not found');
      expect(await state(agent)).toEqual(deletedState);
    },
  );

  it.each([['activate'], ['reject']])(
    'a delete that lands between the %s read and its write wins',
    async (action) => {
      const agent = await makeAgent('pending', false);
      afterAgentRead = async () => {
        expect((await remove(agent.id)).status).toBe(200);
      };

      const res = await activate(agent.id, action);

      expect(res.status).toBe(404);
      expect(await state(agent)).toEqual(deletedState);
    },
  );

  it.each([['revoked'], ['pending'], ['rejected']])(
    'a %s agent whose user is not deleted is activated',
    async (status) => {
      const agent = await makeAgent(status, false);

      const res = await activate(agent.id);

      expect(res.status).toBe(200);
      expect(await state(agent)).toEqual({
        status: 'active',
        tokenActive: true,
        isDeleted: false,
        userActive: true,
      });
    },
  );

  it('overlapping delete and activate end consistent, without a deadlock', async () => {
    for (let i = 0; i < 12; i++) {
      const agent = await makeAgent('pending', false);

      const [del, act] = await Promise.all([remove(agent.id), activate(agent.id)]);

      expect(del.status).toBe(200);
      expect([200, 404]).toContain(act.status);
      // the delete answered success, so the agent is gone whoever ran first
      expect(await state(agent)).toEqual(deletedState);
    }
  });

  it('a delete whose participant write fails leaves user, token and room untouched', async () => {
    const agent = await makeAgent('active', true);
    const roomId = await joinRoom(agent.userId);
    failParticipantDelete = true;

    const res = await remove(agent.id);

    expect(res.status).toBe(500);
    expect(await state(agent)).toEqual({
      status: 'active',
      tokenActive: true,
      isDeleted: false,
      userActive: true,
    });
    expect(await prisma.roomParticipant.count({ where: { roomId } })).toBe(1);
  });

  it('a second delete that lands after the first one read answers 404', async () => {
    const agent = await makeAgent('active', true);
    afterAgentRead = async () => {
      expect((await remove(agent.id)).status).toBe(200);
    };

    const res = await remove(agent.id);

    expect(res.status).toBe(404);
    expect(await state(agent)).toEqual(deletedState);
  });

  it('a creator account delete that waits on the token row does not deadlock a PATCH that writes it', async () => {
    const creator = await prisma.user.create({
      data: {
        username: `ov-creator-${suffix}`,
        displayName: 'creator',
        userType: 'HUMAN',
        passwordHash: await bcrypt.hash('pw-12345-ab', 4),
      },
    });
    userIds.push(creator.id);
    const creatorJwt = jwt.sign({ userId: creator.id }, process.env.JWT_SECRET!, {
      expiresIn: '1h',
    });
    const agent = await makeAgent('active', true, creator.id);
    let accountDelete!: Promise<{ status: number }>;
    let blockedBehindPatch = false;
    // The PATCH holds the token row here. The creator's account delete is
    // sent now and is waited for until Postgres reports a backend blocked on
    // a lock, so the two requests overlap before the PATCH writes.
    beforeTokenUpdate = async () => {
      accountDelete = request(app)
        .delete('/api/auth/me')
        .set('Authorization', `Bearer ${creatorJwt}`)
        .send({ password: 'pw-12345-ab' })
        .then((r) => r);
      for (let i = 0; i < 100 && !blockedBehindPatch; i++) {
        await sleep(50);
        const waiting = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        blockedBehindPatch = Number(waiting[0].n) > 0;
      }
    };

    const res = await patch(agent.id, { isActive: false, description: 'new' });
    const del = await accountDelete;

    expect(blockedBehindPatch).toBe(true);
    expect(del.status).toBe(200);
    expect([200, 404]).toContain(res.status);
    expect(await prisma.user.findUnique({ where: { id: creator.id } })).toBeNull();
  });

  it.each([
    ['suspend', false, true, 'suspended'],
    ['enable', true, false, 'activated'],
  ])(
    '%s arriving while the opposite write is uncommitted ends as requested with the matching event',
    async (_name, requested, heldValue, event) => {
      const agent = await makeAgent('active', !heldValue);
      const roomId = await joinRoom(agent.userId);
      let release!: () => void;
      let held!: () => void;
      const heldGate = new Promise<void>((r) => (held = r));
      const releaseGate = new Promise<void>((r) => (release = r));
      const holder = prisma.$transaction(async (tx) => {
        await tx.agentToken.update({
          where: { id: agent.id },
          data: { isActive: heldValue as boolean },
        });
        held();
        await releaseGate;
      });
      await heldGate;
      // .then starts the request now; a supertest request is lazy until then
      const pending = patch(agent.id, { isActive: requested }).then((r) => r);
      await sleep(400);
      release();
      await holder;

      const res = await pending;

      expect(res.status).toBe(200);
      expect(res.body.isActive).toBe(requested);
      const row = await prisma.agentToken.findUniqueOrThrow({ where: { id: agent.id } });
      expect(row.isActive).toBe(requested);
      expect(warnings.filter((w) => w.roomId === roomId)).toEqual([
        { type: event, roomId },
      ]);
    },
  );
});
