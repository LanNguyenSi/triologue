/**
 * Agent visibility on the three project-team add routes, driven over HTTP
 * with a mocked prisma (no DB): POST /api/projects/:id/team and both
 * POST /api/projects/:id/team/invite variants (by username, by agentUserId).
 *
 * All three share checkAgentVisibility (server/src/utils/agentVisibility.ts).
 * Before it, /:id/team added ANY user by id without the visibility check the
 * invite routes ran, so a foreign private agent could be put on a project
 * team (and into its room as a RoomParticipant) by a stranger. The rule:
 * the requester may add an agent when they created its active token, are an
 * admin, the token is public, or its sharedWith list holds them; an agent
 * with no active token is refused as inactive; humans need no token.
 *
 * Every row asserts the response (status, message) and, at the mocked prisma
 * boundary, whether the team UPDATE ($executeRaw) and the roomParticipant
 * upsert ran. A refusal must leave both at zero: 403 and no RoomParticipant.
 *
 * Mutation-check intent: drop the route-side refusal check on any of the
 * three routes -> its 403 rows answer 200 and write; drop a condition inside
 * checkAgentVisibility -> its allowed row answers 403 (admin, public,
 * sharedWith-with-requester) or its refused row answers 200 (createdById,
 * sharedWith-without-requester); make the HUMAN skip never match -> the
 * human row answers 403; make the no-token refusal never fire -> the
 * inactive-agent row answers 500.
 *
 * New file because no existing suite drives these routes without a real
 * Postgres (projectTeam.db.test.ts is RUN_DB_TESTS-gated) and none asserts
 * the agent visibility rule at all; the mock set follows
 * projects-attachments.test.ts.
 */

const currentUser: {
  id: string;
  username: string;
  userType: string;
  isAdmin: boolean;
} = {
  id: 'user-1',
  username: 'owner1',
  userType: 'HUMAN',
  isAdmin: false,
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    (req as { user: unknown }).user = currentUser;
    next();
  },
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    project: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    agentToken: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../services/inboxService', () => ({
  createInboxItems: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/resultRouterService', () => ({
  onTaskStatusChanged: jest.fn().mockResolvedValue(undefined),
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

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { projectRoutes } from '../routes/projects';

const PROJECT = {
  id: 'project-1',
  ownerId: 'user-1',
  name: 'Project One',
  roomId: 'room-1',
  teamMemberIds: ['user-1'],
};

const AGENT = { id: 'agent-1', username: 'foreign-agent', userType: 'AI_AGENT' };
let agentUserType = 'AI_AGENT';
const HUMAN = { id: 'human-2', username: 'human2', userType: 'HUMAN' };

interface MockToken {
  createdById: string;
  visibility: string;
  sharedWith: string[];
}

const findUnique = prisma.project.findUnique as jest.Mock;
const userFindUnique = prisma.user.findUnique as jest.Mock;
const tokenFindFirst = prisma.agentToken.findFirst as jest.Mock;
const $transaction = prisma.$transaction as jest.Mock;

let executeRaw: jest.Mock;
let upsert: jest.Mock;
let txProjectFindUnique: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  currentUser.id = 'user-1';
  currentUser.isAdmin = false;
  agentUserType = 'AI_AGENT';

  findUnique.mockResolvedValue(PROJECT);
  userFindUnique.mockImplementation(
    async (args: { where: { id?: string; username?: string } }) => {
      const target = args.where.username ? AGENT : args.where.id === HUMAN.id ? HUMAN : AGENT;
      return target === AGENT ? { ...target, userType: agentUserType, isActive: true } : { ...target, isActive: true };
    },
  );

  executeRaw = jest.fn().mockResolvedValue(1);
  upsert = jest.fn().mockResolvedValue({});
  txProjectFindUnique = jest.fn().mockResolvedValue({
    ...PROJECT,
    teamMemberIds: [...PROJECT.teamMemberIds, AGENT.id],
  });
  $transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: executeRaw,
        roomParticipant: { upsert },
        project: { findUnique: txProjectFindUnique },
      }),
  );
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectRoutes);
  app.set('io', null);
  return app;
}

const NOT_VISIBLE = 'Agent is not visible to this project owner';
const NOT_ACTIVE = 'Agent is not active';

interface AddRow {
  label: string;
  userId: string;
  token: MockToken | null;
  admin?: boolean;
  userType?: string;
  status: number;
  error?: string;
  writes: boolean;
}

// Which input wins per row is stated in the label: a refusal (403) only when
// no allowance applies, the admin allowance outranks a foreign private token,
// and an absent active token outranks every allowance (checked first).
const TEAM_ADD_ROWS: AddRow[] = [
  {
    label: 'a foreign private agent is refused and nothing is written',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    label: 'an agent whose token is shared with someone else is refused',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'shared', sharedWith: ['user-3'] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    label: 'an agent with no active token is refused as inactive',
    userId: AGENT.id,
    token: null,
    status: 403,
    error: NOT_ACTIVE,
    writes: false,
  },
  {
    label: 'the requester own agent is added',
    userId: AGENT.id,
    token: { createdById: 'user-1', visibility: 'private', sharedWith: [] },
    status: 200,
    writes: true,
  },
  {
    label: 'a public agent of another user is added',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'public', sharedWith: [] },
    status: 200,
    writes: true,
  },
  {
    label: 'an agent shared with the requester is added',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'shared', sharedWith: ['user-1'] },
    status: 200,
    writes: true,
  },
  {
    label: 'an admin requester may add a foreign private agent',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    admin: true,
    status: 200,
    writes: true,
  },
  {
    label: 'a legacy-userType agent with a foreign private token is refused',
    userId: AGENT.id,
    userType: 'AI_OTHER',
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    label: 'a foreign private token whose sharedWith holds the requester is refused',
    userId: AGENT.id,
    token: { createdById: 'user-2', visibility: 'private', sharedWith: ['user-1'] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    label: 'a human is added without any agent token',
    userId: HUMAN.id,
    token: null,
    status: 200,
    writes: true,
  },
];

describe.each(TEAM_ADD_ROWS)('POST /api/projects/:id/team, $label', (row) => {
  it('answers with the decided status and the matching write behaviour', async () => {
    tokenFindFirst.mockResolvedValue(row.token);
    if (row.admin) currentUser.isAdmin = true;
    if (row.userType) agentUserType = row.userType;

    const res = await request(buildApp())
      .post('/api/projects/project-1/team')
      .send({ userId: row.userId });

    expect(res.status).toBe(row.status);
    if (row.error) {
      expect(res.body.error).toBe(row.error);
    }
    // Only an active, non-revoked token can grant anything (human rows
    // never look one up).
    if (row.userId === AGENT.id) {
      expect(tokenFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: AGENT.id, isActive: true, status: 'active' },
        }),
      );
    } else {
      expect(tokenFindFirst).not.toHaveBeenCalled();
    }
    // The team UPDATE and the room membership are the writes a refusal must
    // not reach.
    expect(executeRaw).toHaveBeenCalledTimes(row.writes ? 1 : 0);
    expect(upsert).toHaveBeenCalledTimes(row.writes ? 1 : 0);
  });
});

type InviteMode = 'username' | 'agentUserId';

// Each invite mode x outcome is one row: the two inline checks that used to
// live in the invite routes are gone, so these rows are what pins that both
// modes still answer through the shared function.
const INVITE_ROWS: Array<{ mode: InviteMode; label: string; token: MockToken | null; admin?: boolean; userType?: string; status: number; error?: string; writes: boolean }> = (
  ['username', 'agentUserId'] as InviteMode[]
).flatMap((mode) => [
  {
    mode,
    label: 'refuses a foreign private agent',
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    mode,
    label: 'adds the requester own agent',
    token: { createdById: 'user-1', visibility: 'private', sharedWith: [] },
    status: 200,
    writes: true,
  },
  {
    mode,
    label: 'adds a foreign private agent for an admin owner',
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    admin: true,
    status: 200,
    writes: true,
  },
  {
    mode,
    label: 'refuses a legacy-userType agent with a foreign private token',
    userType: 'AI_OTHER',
    token: { createdById: 'user-2', visibility: 'private', sharedWith: [] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
  {
    mode,
    label: 'refuses a foreign private token whose sharedWith holds the requester',
    token: { createdById: 'user-2', visibility: 'private', sharedWith: ['user-1'] },
    status: 403,
    error: NOT_VISIBLE,
    writes: false,
  },
]);

describe.each(INVITE_ROWS)(
  'POST /api/projects/:id/team/invite via $mode, $label',
  (row) => {
    it('answers with the decided status and the matching write behaviour', async () => {
      tokenFindFirst.mockResolvedValue(row.token);
      if (row.admin) currentUser.isAdmin = true;
      if (row.userType) agentUserType = row.userType;

      const body =
        row.mode === 'username'
          ? { username: AGENT.username }
          : { agentUserId: AGENT.id };
      const res = await request(buildApp())
        .post('/api/projects/project-1/team/invite')
        .send(body);

      expect(res.status).toBe(row.status);
      if (row.error) {
        expect(res.body.error).toBe(row.error);
      }
      expect(executeRaw).toHaveBeenCalledTimes(row.writes ? 1 : 0);
      expect(upsert).toHaveBeenCalledTimes(row.writes ? 1 : 0);
    });
  },
);
