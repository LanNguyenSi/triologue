/**
 * Daily mention quota on the task status summary, driven through the real
 * services/resultRouterService.onTaskStatusChanged (a new file: every existing
 * suite mocks this service, so none reaches the real postSystemMessage path).
 *
 * The summary is posted with the human who changed the status as sender and
 * carries @assignee, @reviewer and the user-authored task title, so the agent
 * gateway can wake a mentioned agent regardless of messageType. postSystemMessage
 * now bills that send through the shared helper applyMentionQuota before it
 * writes. Only the outer boundary is asserted: the content prisma.message.create
 * receives, whether the daily credit moved (the fake Redis counter), and whether
 * mentionsHandle (the gateway's own rule, imported, never a copied regex) still
 * finds an agent in the posted text. Own agents and quotaExempt agents are the
 * helper's decision, not reimplemented here.
 *
 * The status change itself never depends on the quota: a Redis failure fails
 * open inside the limiter, and any throw in postSystemMessage stays in its
 * existing try/catch. Mutation-check intent: removing the applyMentionQuota
 * call stops billing every billable row; removing the defuse lets an
 * over-the-limit summary keep a waking mention; defusing by stripping every "@"
 * (or by dropping the "not after a word character" rule-1 precondition) breaks
 * an e-mail or file-name row, whose ASCII "@" must survive; replacing the
 * mention "@" with "@" instead of U+FF20 leaves a waking mention; removing the
 * senderUserType argument charges an agent sender as if it were human; reading
 * the route's updater type as HUMAN (the PATCH row) bills an agent; defusing on
 * the warning threshold too (the 12th-credit row) strips a mention the sender
 * may still use.
 */

let currentUser: { id: string; username: string; userType: string; displayName: string; isAdmin: boolean };

jest.mock('../middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    (req as { user: unknown }).user = currentUser;
    next();
  },
}));

jest.mock('../services/taskPushService', () => ({
  emitTaskAssignedIfAgent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../plugins/manager', () => ({
  pluginManager: {
    emit: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn(),
    isPluginActive: jest.fn().mockReturnValue(false),
  },
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    task: { findUnique: jest.fn(), update: jest.fn() },
    roomParticipant: { findUnique: jest.fn() },
    agentAuditLog: { create: jest.fn() },
    project: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    message: { create: jest.fn() },
    room: { update: jest.fn() },
    agentToken: { findMany: jest.fn() },
  },
}));

jest.mock('../services/inboxService', () => ({
  createInboxItems: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import prisma from '../lib/prisma';
import { onTaskStatusChanged } from '../services/resultRouterService';
import { setMentionRedis, type MentionRedis } from '../services/mentionLimiter';
import { mentionsHandle } from '../utils/mentions';
import type { IoLike } from '../types/io';
import express from 'express';
import request from './helpers/loopbackRequest';
import { projectRoutes } from '../routes/projects';

class FakeRedis implements MentionRedis {
  counters = new Map<string, number>();
  expireAt() {
    return Promise.resolve(1);
  }
  incr(key: string) {
    const next = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, next);
    return Promise.resolve(next);
  }
  get(key: string) {
    const v = this.counters.get(key);
    return Promise.resolve(v === undefined ? null : String(v));
  }
  del(key: string) {
    return Promise.resolve(this.counters.delete(key) ? 1 : 0);
  }
}

const day = () => new Date().toISOString().split('T')[0];
const creditKey = (userId: string) => `mention:budget:${userId}:${day()}`;
const UPDATER = 'user-1';

interface RoomAgent {
  mentionKey: string;
  createdById: string;
  quotaExempt: boolean;
  agentUser: { username: string };
}

const foreign = (username: string): RoomAgent => ({
  mentionKey: `${username}-key`,
  createdById: 'someone-else',
  quotaExempt: false,
  agentUser: { username },
});

// Handles the gateway could dispatch on for a room's agents: both the mention
// key and the username, exactly what the helper scans.
const roomHandles = (agents: RoomAgent[]): string[] =>
  agents.flatMap((a) => [a.agentUser.username, a.mentionKey]);

const mentionedHandle = (content: string, agents: RoomAgent[]): string | null =>
  roomHandles(agents).find((h) => mentionsHandle(content, h)) ?? null;

interface Row {
  case: string;
  updatedByUserType: string;
  title: string;
  assigneeId: string;
  users: Record<string, string>;
  agents: RoomAgent[];
  usedBefore: number;
  // Expected daily-credit movement for the updater: 'bill' = +1, 'none' = 0,
  // 'inc' = still increments (a spent limit still increments but is refused).
  credit: 'bill' | 'none' | 'inc';
  // Whether the posted content still wakes a room agent via mentionsHandle.
  wakesAgent: boolean;
  // For a defused (over-the-limit) row that carries a non-mention "@" (an
  // e-mail, a file name): a substring of the title whose ASCII "@" must survive
  // the defusal byte-for-byte. Absent on rows whose only "@" are mentions.
  retainedAt?: string;
  // Status the summary is built for (default done) and, for in_review, the
  // reviewer the summary names as @handle.
  newStatus?: 'done' | 'in_review';
  reviewerId?: string;
}

const rows: Row[] = [
  {
    case: 'human updater, foreign agent assignee, under the limit: posted with mention and billed',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 0,
    credit: 'bill',
    wakesAgent: true,
  },
  {
    case: 'human updater over the limit: posted defused, no agent woken',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
  },
  {
    case: 'human updater, own agent assignee: no charge',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'agent-own',
    users: { 'agent-own': 'ownagent' },
    agents: [
      {
        mentionKey: 'ownagent-key',
        createdById: UPDATER,
        quotaExempt: false,
        agentUser: { username: 'ownagent' },
      },
    ],
    usedBefore: 0,
    credit: 'none',
    wakesAgent: true,
  },
  {
    case: 'human updater, quotaExempt agent assignee: no charge',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'agent-exempt',
    users: { 'agent-exempt': 'exemptagent' },
    agents: [
      {
        mentionKey: 'exemptagent-key',
        createdById: 'someone-else',
        quotaExempt: true,
        agentUser: { username: 'exemptagent' },
      },
    ],
    usedBefore: 0,
    credit: 'none',
    wakesAgent: true,
  },
  {
    case: 'agent updater (AI_AGENT): never billed',
    updatedByUserType: 'AI_AGENT',
    title: 'Login bug',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 0,
    credit: 'none',
    wakesAgent: true,
  },
  {
    case: 'human updater, no agent assignee but @agent in the title: billed',
    updatedByUserType: 'HUMAN',
    title: '@foreignagent login bug',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee' },
    agents: [foreign('foreignagent')],
    usedBefore: 0,
    credit: 'bill',
    wakesAgent: true,
  },
  {
    case: 'human updater over the limit, two @agents only in the title: posted defused, no agent woken',
    updatedByUserType: 'HUMAN',
    title: '@foreignagent and @otheragent login',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee' },
    agents: [foreign('foreignagent'), foreign('otheragent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
  },
  {
    case: 'in_review, human updater, foreign agent reviewer, under the limit: posted with mention and billed',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee', 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 0,
    credit: 'bill',
    wakesAgent: true,
    newStatus: 'in_review',
    reviewerId: 'agent-foreign',
  },
  {
    case: 'in_review, agent updater, foreign agent reviewer: never billed',
    updatedByUserType: 'AI_AGENT',
    title: 'Login bug',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee', 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 0,
    credit: 'none',
    wakesAgent: true,
    newStatus: 'in_review',
    reviewerId: 'agent-foreign',
  },
  {
    // The limiter reports the warning on the 12th credit (usedBefore 11). The
    // summary has no channel to show it, so it is dropped and the mention
    // stays: only a spent limit defuses.
    case: 'human updater on the warning threshold: billed, mention kept, agent woken',
    updatedByUserType: 'HUMAN',
    title: 'Login bug',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 11,
    credit: 'bill',
    wakesAgent: true,
  },
  {
    // Over the limit the built @assignee is defused, but the "@" inside the
    // e-mail is preceded by a word character, so rule 1 excludes it and the
    // defusal leaves "ops@a.de" untouched.
    case: 'human updater over the limit, an e-mail in the title: mention defused, the e-mail "@" kept',
    updatedByUserType: 'HUMAN',
    title: 'Ping ops@a.de about login',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
    retainedAt: 'ops@a.de',
  },
  {
    // Same boundary from the other side: the "@" in a file name sits after a
    // word character, so it is not a mention candidate and is not replaced.
    case: 'human updater over the limit, a file name logo@2x.png in the title: mention defused, the name kept',
    updatedByUserType: 'HUMAN',
    title: 'Resize logo@2x.png for login',
    assigneeId: 'agent-foreign',
    users: { 'agent-foreign': 'foreignagent' },
    agents: [foreign('foreignagent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
    retainedAt: 'logo@2x.png',
  },
  {
    // A title that opens with the mention: the "@" is preceded by the opening
    // quote of the summary's Task "..." wrapper, a non-word character, so rule 1
    // reads it as a handle and the defusal replaces it.
    case: 'human updater over the limit, @agent at the start of the title: that mention is defused too',
    updatedByUserType: 'HUMAN',
    title: '@foreignagent login bug',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee' },
    agents: [foreign('foreignagent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
  },
  {
    // The same mention after a parenthesis: rule 1 excludes only the five
    // characters [A-Za-z0-9_.-], so a "(" still lets the "@" start a handle and
    // the defusal must catch it here too.
    case: 'human updater over the limit, @agent after a "(" in the title: that mention is defused too',
    updatedByUserType: 'HUMAN',
    title: '(@foreignagent) login bug',
    assigneeId: 'assignee-human',
    users: { 'assignee-human': 'humanassignee' },
    agents: [foreign('foreignagent')],
    usedBefore: 15,
    credit: 'inc',
    wakesAgent: false,
  },
];

let redis: FakeRedis;

function setupRow(row: Row) {
  (prisma.task.findUnique as jest.Mock).mockResolvedValue({
    id: 'task-1',
    title: row.title,
    assignedTo: row.assigneeId,
    reviewedBy: row.reviewerId ?? null,
    status: row.newStatus ?? 'done',
    createdAt: new Date(Date.now() - 90_000),
    attachments: [],
  });
  (prisma.project.findUnique as jest.Mock).mockResolvedValue({
    id: 'project-1',
    name: 'Project',
    ownerId: 'owner-1',
    roomId: 'room-1',
  });
  (prisma.user.findUnique as jest.Mock).mockImplementation(({ where }: { where: { id: string } }) =>
    Promise.resolve(
      row.users[where.id] ? { username: row.users[where.id], displayName: row.users[where.id] } : null,
    ),
  );
  (prisma.agentToken.findMany as jest.Mock).mockResolvedValue(row.agents);
  (prisma.message.create as jest.Mock).mockResolvedValue({ id: 'msg-1' });
  (prisma.room.update as jest.Mock).mockResolvedValue({});
  redis.counters.set(creditKey(UPDATER), row.usedBefore);
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MENTION_UNLIMITED_USER_IDS;
  redis = new FakeRedis();
  setMentionRedis(redis);
});

afterAll(() => {
  delete process.env.MENTION_UNLIMITED_USER_IDS;
  setMentionRedis(null);
});

describe('status summary: daily mention quota and defusal', () => {
  it.each(rows)('$case', async (row) => {
    setupRow(row);
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    const io: IoLike = { to };

    await onTaskStatusChanged({
      io,
      taskId: 'task-1',
      projectId: 'project-1',
      oldStatus: 'in_progress',
      newStatus: row.newStatus ?? 'done',
      updatedBy: UPDATER,
      updatedByUserType: row.updatedByUserType,
    });

    // The summary is always posted, over the limit included.
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    const posted: string = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(to).toHaveBeenCalledWith('room-1');
    expect(emit).toHaveBeenCalledWith('message:new', { id: 'msg-1' });

    // Credit movement for the human updater.
    const after = redis.counters.get(creditKey(UPDATER)) ?? 0;
    if (row.credit === 'bill') expect(after).toBe(row.usedBefore + 1);
    else if (row.credit === 'none') expect(after).toBe(row.usedBefore);
    else expect(after).toBe(row.usedBefore + 1);

    // Whether a room agent is still woken, judged by the gateway's own rule.
    const woken = mentionedHandle(posted, row.agents);
    if (row.wakesAgent) expect(woken).not.toBeNull();
    else {
      // Defused: mentionsHandle is false for every possible room handle (both
      // the mention key and the username of every room agent).
      expect(woken).toBeNull();
      // The defusal is targeted: a non-mention "@" (e-mail, file name) that
      // rule 1 excludes is kept byte-for-byte.
      if (row.retainedAt) expect(posted).toContain(row.retainedAt);
    }
  });

  it('a Redis outage fails open: the summary is still posted with its mention', async () => {
    const row = rows[0];
    setupRow(row);
    setMentionRedis(null); // no client: the limiter fails open and allows

    await onTaskStatusChanged({
      io: { to: () => ({ emit: jest.fn() }) },
      taskId: 'task-1',
      projectId: 'project-1',
      oldStatus: 'in_progress',
      newStatus: 'done',
      updatedBy: UPDATER,
      updatedByUserType: 'HUMAN',
    });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    const posted: string = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(mentionedHandle(posted, row.agents)).not.toBeNull();
  });

  it('a quota DB failure stays best effort and never throws to the caller', async () => {
    setupRow(rows[0]);
    (prisma.agentToken.findMany as jest.Mock).mockRejectedValue(new Error('db down'));

    await expect(
      onTaskStatusChanged({
        io: { to: () => ({ emit: jest.fn() }) },
        taskId: 'task-1',
        projectId: 'project-1',
        oldStatus: 'in_progress',
        newStatus: 'done',
        updatedBy: UPDATER,
        updatedByUserType: 'HUMAN',
      }),
    ).resolves.toBeUndefined();

    // The throw is caught inside postSystemMessage, so no summary is written,
    // but the status change that already committed is never rolled back here.
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/projects/tasks/:id: the route hands the real updater type to the summary', () => {
  // The route is the only caller of onTaskStatusChanged and passes
  // req.user.userType through; the service stays real. An agent that finishes
  // its own task must not be billed, even when its summary names a foreign
  // agent and the daily credit is spent (a type read as HUMAN would bill it
  // and strip the mention).
  it('an AI_AGENT moving its task to done spends no credit and its summary still wakes the agent', async () => {
    const AGENT_ID = 'agent-updater';
    currentUser = {
      id: AGENT_ID,
      username: 'updateragent',
      userType: 'AI_AGENT',
      displayName: 'Updater',
      isAdmin: false,
    };
    const agents = [foreign('foreignagent')];
    (prisma.task.findUnique as jest.Mock).mockResolvedValue({
      id: 'task-1',
      projectId: 'project-1',
      title: '@foreignagent login bug',
      assignedTo: AGENT_ID,
      reviewedBy: null,
      status: 'in_progress',
      createdAt: new Date(Date.now() - 90_000),
      attachments: [],
      project: { id: 'project-1', ownerId: 'owner-1', roomId: 'room-1', teamMemberIds: [AGENT_ID] },
    });
    (prisma.task.update as jest.Mock).mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: 'task-1',
        title: '@foreignagent login bug',
        assignedTo: AGENT_ID,
        reviewedBy: null,
        attachments: [],
        ...data,
      }),
    );
    (prisma.project.findUnique as jest.Mock).mockResolvedValue({
      id: 'project-1',
      name: 'Project',
      ownerId: 'owner-1',
      roomId: 'room-1',
    });
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ username: 'updateragent' });
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue(agents);
    (prisma.message.create as jest.Mock).mockResolvedValue({ id: 'msg-1' });
    (prisma.room.update as jest.Mock).mockResolvedValue({});
    (prisma.agentAuditLog.create as jest.Mock).mockResolvedValue({});
    redis.counters.set(creditKey(AGENT_ID), 15);

    const app = express();
    app.use(express.json());
    app.use('/api/projects', projectRoutes);
    app.set('io', null);

    const res = await request(app).patch('/api/projects/tasks/task-1').send({ status: 'done' });

    expect(res.status).toBe(200);
    expect(redis.counters.get(creditKey(AGENT_ID))).toBe(15);
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    const posted: string = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(mentionedHandle(posted, agents)).not.toBeNull();
  });
});
