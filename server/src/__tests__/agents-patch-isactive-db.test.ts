/**
 * DB-backed check of PATCH /api/agents/:id with isActive:true against a real
 * row: a revoked row stays disabled and keeps its metadata, and a revoke that
 * lands between the route's status read and its write (forced through a
 * $extends hook, as projectTeam.db.test.ts forces its interleavings) gives
 * 409 and leaves the metadata alone. Gated on
 * RUN_DB_TESTS=1 (needs a migrated Postgres). New file because no DB-backed
 * test of the agent PATCH route exists.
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
    await prisma.$disconnect();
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
