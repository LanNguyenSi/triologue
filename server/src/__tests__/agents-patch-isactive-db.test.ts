/**
 * DB-backed check of PATCH /api/agents/:id with isActive:true against a real
 * row: a revoked row stays disabled and keeps its metadata, and when the same
 * enabling PATCH runs concurrently with the soft delete (DELETE /:id) the row
 * never ends up revoked with isActive true, whichever request wins. Gated on
 * RUN_DB_TESTS=1 (needs a migrated Postgres). New file because no DB-backed
 * test of the agent PATCH route exists.
 */

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from './helpers/loopbackRequest';
import { app } from '../index';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const dbTestsEnabled =
  process.env.RUN_DB_TESTS === '1' || process.env.RUN_DB_TESTS === 'true';
const describeOrSkip = dbTestsEnabled ? describe : describe.skip;

const suffix = crypto.randomBytes(4).toString('hex');
const userIds: string[] = [];

describeOrSkip('PATCH /api/agents/:id isActive:true (database)', () => {
  let adminJwt: string;
  let adminId: string;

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

  it('enabling concurrently with the soft delete never leaves a revoked row enabled', async () => {
    for (let i = 0; i < 5; i++) {
      const agent = await makeAgent(`race${i}`, 'active', false);

      const [enable, del] = await Promise.all([
        patch(agent.id, { isActive: true }),
        request(app)
          .delete(`/api/agents/${agent.id}`)
          .set('Authorization', `Bearer ${adminJwt}`),
      ]);

      expect(del.status).toBe(200);
      expect([200, 409]).toContain(enable.status);
      const row = await prisma.agentToken.findUniqueOrThrow({ where: { id: agent.id } });
      expect(row).toMatchObject({ status: 'revoked', isActive: false });
    }
  });
});
