/**
 * Security tests for src/routes/approvals.ts (d065de21)
 *
 * Fixes the broken-access-control gap: previously `authenticate` alone
 * guarded every route, so ANY authenticated caller — including the
 * requesting agent's own token — could decide any approval. This suite
 * covers the new authz model documented at the top of approvals.ts:
 *
 *   - GET /, GET /:id            → requireHuman
 *   - PATCH /:id/decide          → requireHuman AND (isAdmin OR
 *     project owner/team-member when projectId is set; admin-only when
 *     projectId is null)
 *   - Entitlement (403) is checked BEFORE the pending-state (409) check,
 *     so a non-entitled caller can't probe approval state via status code.
 *
 * Task-scoped approvals (taskId set) are consent to use the task creator's
 * connected account, so only an admin or the task's createdBy may decide or
 * read them; a project owner or team member who is not the creator may not.
 *
 * Mutation-check intent: commenting out the `canDecideApproval` guard (the
 * `if (!allowed) return res.status(403)...` block) should turn every 403
 * assertion below into a 200/409, so those tests fail. Dropping the taskId
 * branch of canDecideApproval (falling through to the project rule) turns the
 * owner, team-member, missing-task and null-creator rows of the task-scoped
 * table into 200s; comparing the creator against the wrong id, or letting a
 * null createdBy match, turns the creator and null-creator rows around.
 */

let currentUser: {
  id: string;
  username: string;
  userType: string;
  displayName: string;
  isAdmin: boolean;
};

jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
      (req as { user: unknown }).user = currentUser;
      next();
    },
  };
});

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    approvalRequest: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    project: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    task: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

jest.mock('../services/auditService', () => ({
  logAuditEvent: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { logAuditEvent } from '../services/auditService';
import approvalsRouter from '../routes/approvals';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/approvals', approvalsRouter);
  return app;
}

const ADMIN_HUMAN = {
  id: 'user-admin',
  username: 'admin',
  userType: 'HUMAN',
  displayName: 'Admin',
  isAdmin: true,
};
const OWNER_HUMAN = {
  id: 'user-owner',
  username: 'owner',
  userType: 'HUMAN',
  displayName: 'Owner',
  isAdmin: false,
};
const TEAM_MEMBER_HUMAN = {
  id: 'user-team1',
  username: 'team1',
  userType: 'HUMAN',
  displayName: 'Team Member',
  isAdmin: false,
};
const UNRELATED_HUMAN = {
  id: 'user-other',
  username: 'other',
  userType: 'HUMAN',
  displayName: 'Unrelated',
  isAdmin: false,
};
// The requesting agent's own token — also admin-flagged, to prove requireHuman
// (not the isAdmin check) is what blocks self-approval.
const REQUESTER_AGENT = {
  id: 'agent-1',
  username: 'agent-1',
  userType: 'AI_AGENT',
  displayName: 'Agent',
  isAdmin: true,
};

const PROJECT = { ownerId: 'user-owner', teamMemberIds: ['user-team1'] };

const PENDING_SCOPED = {
  id: 'approval-1',
  status: 'pending',
  projectId: 'proj-1',
  connectorId: 'jira',
  actionId: 'create_ticket',
  riskLevel: 'medium',
  requestedBy: 'agent-1',
  decidedBy: null,
  decisionNote: null,
  decidedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const APPROVED_SCOPED = { ...PENDING_SCOPED, id: 'approval-2', status: 'approved' };

const PENDING_UNSCOPED = { ...PENDING_SCOPED, id: 'approval-3', projectId: null };

beforeEach(() => {
  currentUser = ADMIN_HUMAN;
  jest.clearAllMocks();
  (prisma.project.findUnique as jest.Mock).mockResolvedValue(PROJECT);
  (prisma.task.findMany as jest.Mock).mockResolvedValue([]);
});

// The task row exists only for the approval's own taskId; any other lookup key
// finds nothing, so a wrong key in canDecideApproval turns creator rows into 403.
function mockTaskByKey(task: { createdBy: string | null } | null) {
  (prisma.task.findUnique as jest.Mock).mockImplementation(
    async ({ where }: { where: { id?: string } }) => (where.id === 'task-1' ? task : null),
  );
}

function decide(id: string, body: Record<string, unknown> = { status: 'approved' }) {
  return request(buildApp()).patch(`/api/approvals/${id}/decide`).send(body);
}

// ── Entitled humans → 200 ────────────────────────────────────────────────

describe('PATCH /:id/decide — entitled humans', () => {
  it('admin human can decide (200), decision persisted', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);
    (prisma.approvalRequest.update as jest.Mock).mockResolvedValue({
      ...PENDING_SCOPED,
      status: 'approved',
      decidedBy: ADMIN_HUMAN.id,
    });

    const res = await decide('approval-1', { status: 'approved', decisionNote: 'ok' });

    expect(res.status).toBe(200);
    expect(res.body.approval.status).toBe('approved');
    expect(prisma.approvalRequest.update).toHaveBeenCalledWith({
      where: { id: 'approval-1' },
      data: {
        status: 'approved',
        decidedBy: ADMIN_HUMAN.id,
        decisionNote: 'ok',
        decidedAt: expect.any(Date),
      },
    });
  });

  it('project owner (non-admin) can decide (200)', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);
    (prisma.approvalRequest.update as jest.Mock).mockResolvedValue({
      ...PENDING_SCOPED,
      status: 'approved',
      decidedBy: OWNER_HUMAN.id,
    });

    const res = await decide('approval-1');

    expect(res.status).toBe(200);
    expect(prisma.approvalRequest.update).toHaveBeenCalled();
  });

  it('project team member can decide (200)', async () => {
    currentUser = TEAM_MEMBER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);
    (prisma.approvalRequest.update as jest.Mock).mockResolvedValue({
      ...PENDING_SCOPED,
      status: 'rejected',
      decidedBy: TEAM_MEMBER_HUMAN.id,
    });

    const res = await decide('approval-1', { status: 'rejected' });

    expect(res.status).toBe(200);
    expect(prisma.approvalRequest.update).toHaveBeenCalled();
  });
});

// ── Non-entitled → 403, no mutation ──────────────────────────────────────

describe('PATCH /:id/decide — non-entitled callers', () => {
  it('unrelated human (not admin/owner/member) → 403, update NOT called', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await decide('approval-1');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.update).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, action: 'approval.decide.denied' }),
    );
  });

  it('agent token (admin-flagged) → 403, blocked by requireHuman regardless of isAdmin', async () => {
    currentUser = REQUESTER_AGENT;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await decide('approval-1');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.update).not.toHaveBeenCalled();
  });

  it('the requesting agent itself cannot self-approve (403)', async () => {
    // REQUESTER_AGENT.id === PENDING_SCOPED.requestedBy — proves self-approval
    // is blocked purely because the caller is not HUMAN, not by ownership.
    expect(REQUESTER_AGENT.id).toBe(PENDING_SCOPED.requestedBy);
    currentUser = REQUESTER_AGENT;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await decide('approval-1');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.update).not.toHaveBeenCalled();
  });
});

// ── projectId === null → admin-only ──────────────────────────────────────

describe('PATCH /:id/decide — unscoped approval (projectId null)', () => {
  it('admin can decide (200)', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_UNSCOPED);
    (prisma.approvalRequest.update as jest.Mock).mockResolvedValue({
      ...PENDING_UNSCOPED,
      status: 'approved',
    });

    const res = await decide('approval-3');

    expect(res.status).toBe(200);
  });

  it('non-admin human (even the would-be project owner) → 403', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_UNSCOPED);

    const res = await decide('approval-3');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.update).not.toHaveBeenCalled();
    // No project to check membership against — must not even query one.
    expect(prisma.project.findUnique).not.toHaveBeenCalled();
  });
});

// ── Task-scoped approvals → task creator or admin only ────────────────────

describe('task-scoped approval (taskId set): creator or admin only', () => {
  const PENDING_TASK_SCOPED = { ...PENDING_SCOPED, id: 'approval-4', taskId: 'task-1' };

  // `task` is what prisma.task.findUnique resolves to (null = no such task).
  // The creator is a team member here, the owner is not the creator, so a row
  // that falls back to the project rule gives the opposite answer.
  const rows: Array<{
    label: string;
    user: typeof ADMIN_HUMAN;
    task: { createdBy: string | null } | null;
    status: number;
  }> = [
    { label: 'the task creator (non-admin team member)', user: TEAM_MEMBER_HUMAN, task: { createdBy: TEAM_MEMBER_HUMAN.id }, status: 200 },
    { label: 'an admin who is not the creator', user: ADMIN_HUMAN, task: { createdBy: TEAM_MEMBER_HUMAN.id }, status: 200 },
    { label: 'the project owner who is not the creator', user: OWNER_HUMAN, task: { createdBy: TEAM_MEMBER_HUMAN.id }, status: 403 },
    { label: 'a team member who is not the creator', user: TEAM_MEMBER_HUMAN, task: { createdBy: 'user-someone-else' }, status: 403 },
    { label: 'an unrelated human', user: UNRELATED_HUMAN, task: { createdBy: TEAM_MEMBER_HUMAN.id }, status: 403 },
    { label: 'the project owner when the task no longer exists', user: OWNER_HUMAN, task: null, status: 403 },
    { label: 'an admin when the task no longer exists', user: ADMIN_HUMAN, task: null, status: 200 },
    { label: 'the project owner when the task has no creator (createdBy null)', user: OWNER_HUMAN, task: { createdBy: null }, status: 403 },
    { label: 'an admin when the task has no creator (createdBy null)', user: ADMIN_HUMAN, task: { createdBy: null }, status: 200 },
  ];

  it.each(rows)('decide by $label answers $status', async ({ user, task, status }) => {
    currentUser = user;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_TASK_SCOPED);
    mockTaskByKey(task);
    (prisma.approvalRequest.update as jest.Mock).mockResolvedValue({
      ...PENDING_TASK_SCOPED,
      status: 'approved',
      decidedBy: user.id,
    });

    const res = await decide('approval-4');

    expect(res.status).toBe(status);
    if (status === 200) {
      expect(prisma.approvalRequest.update).toHaveBeenCalledTimes(1);
    } else {
      expect(prisma.approvalRequest.update).not.toHaveBeenCalled();
      expect(logAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          action: 'approval.decide.denied',
          resourceId: 'approval-4',
        }),
      );
    }
  });

  it.each(rows)('read by $label answers $status', async ({ user, task, status }) => {
    currentUser = user;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_TASK_SCOPED);
    mockTaskByKey(task);

    const res = await request(buildApp()).get('/api/approvals/approval-4');

    expect(res.status).toBe(status);
  });
});

// ── Ordering: 403 before 409 ──────────────────────────────────────────────

describe('PATCH /:id/decide — entitlement checked before state (403 not 409)', () => {
  it('a non-entitled caller gets 403 even on an already-decided approval', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(APPROVED_SCOPED);

    const res = await decide('approval-2');

    expect(res.status).toBe(403);
    expect(res.status).not.toBe(409);
  });

  it('an entitled caller still gets 409 on an already-decided approval', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(APPROVED_SCOPED);

    const res = await decide('approval-2');

    expect(res.status).toBe(409);
  });
});

// ── Pre-existing behavior retained ────────────────────────────────────────

describe('PATCH /:id/decide — pre-existing validation', () => {
  it('returns 400 for an invalid status value', async () => {
    currentUser = ADMIN_HUMAN;
    const res = await decide('approval-1', { status: 'maybe' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/approved.*rejected/i);
  });

  it('returns 404 when the approval does not exist', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(null);

    const res = await decide('nonexistent');

    expect(res.status).toBe(404);
  });
});

// ── GET / and GET /:id → requireHuman ──────────────────────────────────────

describe('GET /api/approvals and GET /api/approvals/:id — requireHuman', () => {
  it('GET / allows a human (200)', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([PENDING_SCOPED]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    expect(res.body.approvals).toHaveLength(1);
  });

  it('GET / rejects an agent token (403)', async () => {
    currentUser = REQUESTER_AGENT;

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.findMany).not.toHaveBeenCalled();
  });

  it('GET /:id allows a human (200)', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await request(buildApp()).get('/api/approvals/approval-1');

    expect(res.status).toBe(200);
  });

  it('GET /:id rejects an agent token (403)', async () => {
    currentUser = REQUESTER_AGENT;

    const res = await request(buildApp()).get('/api/approvals/approval-1');

    expect(res.status).toBe(403);
    expect(prisma.approvalRequest.findUnique).not.toHaveBeenCalled();
  });
});

// ── Project scoping on the read surface (946fa940) ──────────────────────
//
// Mutation-check intent: removing the `if (!user.isAdmin)` projectId
// constraint in GET / must fail the list tests below; removing the
// canDecideApproval guard in GET /:id must turn the 403 tests into 200s.

describe('GET /api/approvals — project scoping (946fa940)', () => {
  it('admin sees everything: no project lookup, no projectId constraint', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([PENDING_SCOPED]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    expect(prisma.project.findMany).not.toHaveBeenCalled();
    const where = (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.projectId).toBeUndefined();
  });

  it("non-admin list is constrained to the caller's projects", async () => {
    currentUser = OWNER_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([{ id: 'proj-1' }]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([PENDING_SCOPED]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    expect(prisma.project.findMany).toHaveBeenCalledWith({
      where: { OR: [{ ownerId: 'user-owner' }, { teamMemberIds: { has: 'user-owner' } }] },
      select: { id: true },
    });
    const where = (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.projectId).toEqual({ in: ['proj-1'] });
  });

  it("team member (non-owner) list is constrained to their projects too", async () => {
    currentUser = TEAM_MEMBER_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([{ id: 'proj-1' }]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([PENDING_SCOPED]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    expect(prisma.project.findMany).toHaveBeenCalledWith({
      where: { OR: [{ ownerId: 'user-team1' }, { teamMemberIds: { has: 'user-team1' } }] },
      select: { id: true },
    });
    const where = (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.projectId).toEqual({ in: ['proj-1'] });
    expect(res.body.approvals).toHaveLength(1);
  });

  it('a taskId query filter only narrows, never widens, past the project constraint', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([]);

    const res = await request(buildApp()).get('/api/approvals?taskId=foreign-task');

    expect(res.status).toBe(200);
    const where = (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
    // AND-combined: both the caller's (empty) project set and the taskId apply.
    expect(where.projectId).toEqual({ in: [] });
    expect(where.taskId).toBe('foreign-task');
  });

  it('a human with no projects gets an empty-set constraint (sees nothing, incl. unscoped approvals)', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    const where = (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.projectId).toEqual({ in: [] });
    expect(res.body.approvals).toEqual([]);
  });
});

describe('GET /api/approvals — task-scoped approvals only for the task creator', () => {
  function listWhere() {
    return (prisma.approvalRequest.findMany as jest.Mock).mock.calls[0][0].where;
  }

  it('a team member who created tasks gets those task ids (and null) in the filter', async () => {
    currentUser = TEAM_MEMBER_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([{ id: 'proj-1' }]);
    (prisma.task.findMany as jest.Mock).mockResolvedValue([{ id: 'task-1' }]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(res.status).toBe(200);
    expect(prisma.task.findMany).toHaveBeenCalledWith({
      where: { createdBy: 'user-team1', projectId: { in: ['proj-1'] } },
      select: { id: true },
    });
    expect(listWhere().OR).toEqual([{ taskId: null }, { taskId: { in: ['task-1'] } }]);
  });

  it('a non-creator member gets an empty creator set: no task-scoped approval can match', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([{ id: 'proj-1' }]);
    (prisma.task.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([]);

    await request(buildApp()).get('/api/approvals');

    expect(listWhere().OR).toEqual([{ taskId: null }, { taskId: { in: [] } }]);
  });

  it('approvals without a taskId stay in the list (taskId null arm present)', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.project.findMany as jest.Mock).mockResolvedValue([{ id: 'proj-1' }]);
    (prisma.task.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([PENDING_SCOPED]);

    const res = await request(buildApp()).get('/api/approvals');

    expect(listWhere().OR).toContainEqual({ taskId: null });
    expect(res.body.approvals).toHaveLength(1);
  });

  it('admin list has no creator filter and no task lookup', async () => {
    currentUser = ADMIN_HUMAN;
    (prisma.approvalRequest.findMany as jest.Mock).mockResolvedValue([]);

    await request(buildApp()).get('/api/approvals');

    expect(prisma.task.findMany).not.toHaveBeenCalled();
    expect(listWhere().OR).toBeUndefined();
  });
});

describe('GET /api/approvals/:id — decide-entitlement on read (946fa940)', () => {
  it('project owner (non-admin) can read a scoped approval (200)', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await request(buildApp()).get('/api/approvals/approval-1');

    expect(res.status).toBe(200);
    expect(res.body.approval.id).toBe('approval-1');
  });

  it('project team member (non-admin, non-owner) can read a scoped approval (200)', async () => {
    currentUser = TEAM_MEMBER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await request(buildApp()).get('/api/approvals/approval-1');

    expect(res.status).toBe(200);
    expect(res.body.approval.id).toBe('approval-1');
  });

  it('unrelated human → 403, approval body not returned', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_SCOPED);

    const res = await request(buildApp()).get('/api/approvals/approval-1');

    expect(res.status).toBe(403);
    expect(res.body.approval).toBeUndefined();
  });

  it('unscoped approval (projectId null) is admin-only on read: non-admin → 403', async () => {
    currentUser = OWNER_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(PENDING_UNSCOPED);

    const res = await request(buildApp()).get('/api/approvals/approval-3');

    expect(res.status).toBe(403);
  });

  it('missing approval stays 404 (ids are unguessable cuids; ordering leaks nothing)', async () => {
    currentUser = UNRELATED_HUMAN;
    (prisma.approvalRequest.findUnique as jest.Mock).mockResolvedValue(null);

    const res = await request(buildApp()).get('/api/approvals/missing');

    expect(res.status).toBe(404);
  });
});
