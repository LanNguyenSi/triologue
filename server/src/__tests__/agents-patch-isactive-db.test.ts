/**
 * DB-backed check of PATCH /api/agents/:id with isActive:true against a real
 * row, and of the delete/activate overlap (PATCH /:id/activate against
 * DELETE /:id: a deleted agent is not revived, whatever the interleaving): a revoked row stays disabled and keeps its metadata, and a revoke that
 * lands between the route's status read and its write (forced through a
 * $extends hook, as projectTeam.db.test.ts forces its interleavings) gives
 * 409 and leaves the metadata alone. Gated on
 * RUN_DB_TESTS=1 (needs a migrated Postgres). New file because no DB-backed
 * test of the agent PATCH route exists; the overlap tests live here because
 * they need the same seam and fixtures.
 */

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import express from 'express';
import request from './helpers/loopbackRequest';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// One-shot callback that runs right after the route's first agentToken read.
let afterAgentRead: (() => Promise<void>) | null = null;
const seamClient = prisma.$extends({
  query: {
    agentToken: {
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

function loadApp(): express.Express {
  (globalThis as { prisma?: unknown }).prisma = seamClient;
  let agents!: express.Router;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- the route must import the seam client
    agents = require('../routes/agents').agentRoutes;
  });
  const app = express();
  app.use(express.json());
  app.use('/api/agents', agents);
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

describeOrSkip('PATCH /:id/activate against DELETE /:id (database)', () => {
  let adminJwt: string;
  let adminId: string;
  let app: express.Express;
  let n = 0;

  async function makeAgent(status: string, isActive: boolean) {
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
        createdById: adminId,
        status,
        isActive,
      },
    });
  }

  const call = (method: 'patch' | 'delete', path: string, body: object = {}) =>
    request(app)[method](`/api/agents/${path}`)
      .set('Authorization', `Bearer ${adminJwt}`)
      .send(body);
  const activate = (id: string, action = 'activate') =>
    call('patch', `${id}/activate`, { action });
  const remove = (id: string) => call('delete', id);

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
    await prisma.agentToken.deleteMany({ where: { createdById: adminId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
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
});
