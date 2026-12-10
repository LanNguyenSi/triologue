/**
 * POST /api/rooms/:roomId/invite, driven over HTTP with a mocked prisma
 * (no DB): the linked-project team sync of an invited agent is gated by
 * checkAgentVisibility against the inviter, while the room membership itself
 * is always created.
 *
 * Before the fix syncLinkedProjectTeam added any invited member to the project
 * team with no visibility check, so an agent the inviter could not see (an
 * elevated foreign private agent, or an agent whose token passes the invite
 * rule's isActive lookup but fails the active-token visibility lookup) was put
 * on the project team by the invite. The operator decision is that the room
 * invite still stands, only the team write is withheld and the response
 * reports teamSynced: false. Humans are never gated (AC3).
 *
 * New file because no existing suite drives this route (AC4); the mock set and
 * the per-row write assertions follow projectTeamAgentVisibility.test.ts.
 *
 * Mutation-check intent: drop the visibility branch in syncLinkedProjectTeam
 * (server/src/lib/projectTeam.ts) -> the not-visible rows (elevated foreign
 * private, pending token) get teamSynced true and write the team; drop the
 * requester's isAdmin on the invite sync (server/src/routes/rooms.ts) -> the
 * admin row answers teamSynced false and does not write; route a human through
 * the agent branch -> the human row stops writing and runs an agent lookup.
 */

const currentUser = {
  id: 'user-1',
  username: 'owner1',
  userType: 'HUMAN',
  isAdmin: false,
};

jest.mock('redis', () => ({
  createClient: () => ({
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    smIsMember: jest.fn().mockResolvedValue([]),
  }),
}));

jest.mock('../middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    (req as { user: unknown }).user = currentUser;
    next();
  },
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    roomParticipant: { findUnique: jest.fn(), create: jest.fn() },
    user: { findUnique: jest.fn() },
    agentToken: { findFirst: jest.fn() },
    project: { findFirst: jest.fn() },
    $executeRaw: jest.fn(),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../services/inboxService', () => ({
  createInboxItems: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import { roomRoutes } from '../routes/rooms';

const INVITER = 'user-1';
const INVITEE = 'agent-1';
const PROJECT_ID = 'project-1';

const roomFindUnique = prisma.roomParticipant.findUnique as jest.Mock;
const roomCreate = prisma.roomParticipant.create as jest.Mock;
const userFindUnique = prisma.user.findUnique as jest.Mock;
const tokenFindFirst = prisma.agentToken.findFirst as jest.Mock;
const projectFindFirst = prisma.project.findFirst as jest.Mock;
const executeRaw = prisma.$executeRaw as jest.Mock;

// Per-row state read by the mocks at request time.
let inviteToken: Record<string, unknown> | null = null;
let visibilityToken: Record<string, unknown> | null = null;
let adminFlag = false;
let inviteeUserType = 'AI_AGENT';

beforeEach(() => {
  jest.clearAllMocks();
  currentUser.id = INVITER;
  currentUser.isAdmin = false;
  inviteToken = null;
  visibilityToken = null;
  adminFlag = false;
  inviteeUserType = 'AI_AGENT';

  // The inviter's participation is looked up by INVITER id (must be OWNER);
  // the invitee "already in room" check by the invitee id (must be absent).
  roomFindUnique.mockImplementation(async (args: { where: { userId_roomId?: { userId: string } } }) =>
    args.where.userId_roomId?.userId === INVITER ? { role: 'OWNER' } : null,
  );
  roomCreate.mockResolvedValue({});
  // The invitee is looked up by username, the inviter's isAdmin by id.
  userFindUnique.mockImplementation(async (args: { where: { username?: string } }) =>
    args.where.username
      ? { id: INVITEE, username: 'invited', userType: inviteeUserType, isActive: true }
      : { isAdmin: adminFlag },
  );
  // The invite-rule query selects { userId, isActive } (no status); the
  // visibility query adds status: 'active'. Branching on status lets one mock
  // model an active-but-pending token: present for the invite rule, absent for
  // visibility (the documented trap the brief names).
  tokenFindFirst.mockImplementation(async (args: { where?: { status?: string } }) =>
    args?.where?.status === 'active' ? visibilityToken : inviteToken,
  );
  projectFindFirst.mockResolvedValue({ id: PROJECT_ID });
  executeRaw.mockResolvedValue(1);
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/rooms', roomRoutes);
  app.set('io', null);
  return app;
}

interface Row {
  label: string;
  userType?: string;
  // Active token as the invite rule (isActive only) sees it; null = none.
  inviteToken?: Record<string, unknown> | null;
  // Active+status-active token as checkAgentVisibility sees it; omitted = same
  // as inviteToken; null = passes invite but fails visibility (pending token).
  visibilityToken?: Record<string, unknown> | null;
  admin?: boolean;
  // Caller-observed outcome.
  teamSynced: boolean;
  writesTeam: boolean;
}

// Which input wins is stated per label: an agent reaches the team only when
// the invite rule lets the invite through (elevated, creator or admin) AND
// visibility allows it (admin, creator, public or sharedWith-with-inviter, on
// an active-status token). An agent that passes the invite gate yet is not
// visible is skipped from the team (teamSynced false) but still joins the room.
// Humans are never gated.
const ROWS: Row[] = [
  {
    label: 'adds the inviter own private agent to the room and its team',
    inviteToken: { trustLevel: 'standard', createdById: INVITER, visibility: 'private', sharedWith: [] },
    teamSynced: true,
    writesTeam: true,
  },
  {
    label: 'adds an elevated public agent of another user to the room and its team',
    inviteToken: { trustLevel: 'elevated', createdById: 'user-2', visibility: 'public', sharedWith: [] },
    teamSynced: true,
    writesTeam: true,
  },
  {
    label: 'an elevated agent shared with the inviter joins the room and its team',
    inviteToken: { trustLevel: 'elevated', createdById: 'user-2', visibility: 'shared', sharedWith: [INVITER] },
    teamSynced: true,
    writesTeam: true,
  },
  {
    label: 'an admin inviting a foreign private agent syncs the team',
    inviteToken: { trustLevel: 'standard', createdById: 'user-2', visibility: 'private', sharedWith: [] },
    admin: true,
    teamSynced: true,
    writesTeam: true,
  },
  {
    label: 'an elevated foreign private agent joins the room but not the team',
    inviteToken: { trustLevel: 'elevated', createdById: 'user-2', visibility: 'private', sharedWith: [] },
    teamSynced: false,
    writesTeam: false,
  },
  {
    label: 'an agent with a pending token joins the room but not the team',
    inviteToken: { trustLevel: 'standard', createdById: INVITER, visibility: 'private', sharedWith: [] },
    visibilityToken: null,
    teamSynced: false,
    writesTeam: false,
  },
  {
    label: 'a human invitee joins the room and team with no agent lookup',
    userType: 'HUMAN',
    inviteToken: null,
    teamSynced: true,
    writesTeam: true,
  },
];

describe.each(ROWS)('POST /api/rooms/:roomId/invite, $label', (row) => {
  it('creates the room membership, syncs the team only when visible, reports teamSynced', async () => {
    inviteToken = row.inviteToken ?? null;
    visibilityToken = 'visibilityToken' in row ? row.visibilityToken ?? null : inviteToken;
    adminFlag = Boolean(row.admin);
    if (row.userType) inviteeUserType = row.userType;

    const res = await request(buildApp())
      .post('/api/rooms/room-1/invite')
      .send({ username: 'invited' });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.syncedProjectId).toBe(PROJECT_ID);
    expect(res.body.teamSynced).toBe(row.teamSynced);

    // The room invite always stands: the membership is created even when the
    // team write is withheld (the operator decision).
    expect(roomCreate).toHaveBeenCalledTimes(1);
    // The team write is the outer boundary the visibility rule governs.
    expect(executeRaw).toHaveBeenCalledTimes(row.writesTeam ? 1 : 0);

    // A human is never routed through the agent visibility lookup.
    if (row.userType === 'HUMAN') {
      expect(tokenFindFirst).not.toHaveBeenCalled();
    }
  });
});
