/**
 * POST /api/rooms/:roomId/invite and POST /api/rooms/:roomId/join, driven over
 * HTTP with a mocked prisma (no DB).
 *
 * Invite: the linked-project team sync of an invited agent is gated by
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
 * The invite suite also pins the invite authorization gate (separate case, not
 * a ROWS row, because ROWS asserts a 200): a room owner who is not a system
 * admin inviting a non-elevated agent owned by another user is refused 403 with
 * no membership and no team write. No existing suite covers that 403.
 *
 * Join: a human self-joining a public room whose id links a project creates the
 * membership and runs the team sync as a HUMAN (no agent lookup), reporting
 * syncedProjectId and teamSynced: true; the one team write carries the joiner's
 * id and the linked project's id. Joining a room with no linked project still
 * creates the membership but reports neither syncedProjectId nor a team write
 * (the syncResult-null branch). No existing suite drives this route.
 *
 * New file because no existing suite drives these routes (AC4); the mock set and
 * the per-row write assertions follow projectTeamAgentVisibility.test.ts.
 *
 * Mutation-check intent: drop the visibility branch in syncLinkedProjectTeam
 * (server/src/lib/projectTeam.ts) -> the not-visible rows (elevated foreign
 * private, pending token) get teamSynced true and write the team; drop the
 * requester's isAdmin on the invite sync (server/src/routes/rooms.ts) -> the
 * admin row answers teamSynced false and does not write; route a human through
 * the agent branch -> the human row stops writing and runs an agent lookup;
 * pass the wrong user type to the join sync (server/src/routes/rooms.ts) -> the
 * human join row runs an agent lookup and reports teamSynced false; drop the
 * invite 403 branch (server/src/routes/rooms.ts) -> the foreign non-elevated
 * agent invite answers 200 instead of 403.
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
    room: { findUnique: jest.fn() },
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
// A human joiner who is not already a participant (the roomParticipant mock
// returns an OWNER row only for INVITER, so joining as INVITER would 409).
const JOINER = 'user-3';

const roomFindUnique = prisma.room.findUnique as jest.Mock;
const roomFindUniqueParticipant = prisma.roomParticipant.findUnique as jest.Mock;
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
// The userType the join route reads back from user.findUnique({ id }), and the
// project (if any) linked to the room by project.findFirst({ where: { roomId } }).
let joinerUserType = 'HUMAN';
let linkedProject: Record<string, unknown> | null = { id: PROJECT_ID };

beforeEach(() => {
  jest.clearAllMocks();
  currentUser.id = INVITER;
  currentUser.isAdmin = false;
  inviteToken = null;
  visibilityToken = null;
  adminFlag = false;
  inviteeUserType = 'AI_AGENT';
  joinerUserType = 'HUMAN';
  linkedProject = { id: PROJECT_ID };

  // The join route reads the room first and rejects a private one.
  roomFindUnique.mockResolvedValue({ isPrivate: false });
  // The inviter's participation is looked up by INVITER id (must be OWNER);
  // the invitee/joiner "already in room" check by their id (must be absent).
  roomFindUniqueParticipant.mockImplementation(
    async (args: { where: { userId_roomId?: { userId: string } } }) =>
      args.where.userId_roomId?.userId === INVITER ? { role: 'OWNER' } : null,
  );
  roomCreate.mockResolvedValue({});
  // The invitee is looked up by username; the inviter isAdmin and the joiner
  // userType are read back by id (the join route needs userType from that call).
  userFindUnique.mockImplementation(async (args: { where: { username?: string } }) =>
    args.where.username
      ? { id: INVITEE, username: 'invited', userType: inviteeUserType, isActive: true }
      : { isAdmin: adminFlag, userType: joinerUserType },
  );
  // The invite-rule query selects { userId, isActive } (no status); the
  // visibility query adds status: 'active'. Branching on status lets one mock
  // model an active-but-pending token: present for the invite rule, absent for
  // visibility (the documented trap the brief names).
  tokenFindFirst.mockImplementation(async (args: { where?: { status?: string } }) =>
    args?.where?.status === 'active' ? visibilityToken : inviteToken,
  );
  projectFindFirst.mockImplementation(async () => linkedProject);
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

// The invite authorization gate: a room OWNER who is not a system admin may
// invite only their own or an elevated agent. A non-elevated agent owned by
// another user is refused before any membership or team write. Not a ROWS row
// because ROWS asserts a 200; a separate case keeps the 403 unbranched.
describe('POST /api/rooms/:roomId/invite, a non-admin room owner invites a foreign non-elevated agent', () => {
  it('refuses 403 with no membership and no team write', async () => {
    // INVITER is the room OWNER (participant mock) but isAdmin false; the
    // invitee is an AI_AGENT whose active token is standard and owned by
    // user-2: not elevated, not the inviter's, inviter not an admin.
    adminFlag = false;
    inviteToken = { trustLevel: 'standard', createdById: 'user-2', visibility: 'private', sharedWith: [] };
    visibilityToken = inviteToken;

    const res = await request(buildApp())
      .post('/api/rooms/room-1/invite')
      .send({ username: 'invited' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('You can only invite your own agents to rooms');
    expect(roomCreate).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });
});

// The team write is a tagged-template $executeRaw call: the ids are the
// interpolated values (index 1+), not part of the SQL text (index 0).
function interpolatedValues(call: unknown[]): unknown[] {
  return call.slice(1).flatMap((v) => (Array.isArray(v) ? v : [v]));
}

interface JoinRow {
  label: string;
  linkedProject: Record<string, unknown> | null;
  // Caller-observed outcome; absent means the field must not appear.
  syncedProjectId?: string;
  teamSynced?: boolean;
  writesTeam: boolean;
}

// A human self-joining a public room: the membership is always created; the
// linked-project team write happens only when a project is linked to the room
// (the syncResult-null branch). The joiner is always a HUMAN, so the agent
// visibility lookup never runs.
const JOIN_ROWS: JoinRow[] = [
  {
    label: 'a human joining a public room with a linked project syncs the team',
    linkedProject: { id: PROJECT_ID },
    syncedProjectId: PROJECT_ID,
    teamSynced: true,
    writesTeam: true,
  },
  {
    label: 'a human joining a public room with no linked project writes no team',
    linkedProject: null,
    writesTeam: false,
  },
];

describe.each(JOIN_ROWS)('POST /api/rooms/:roomId/join, $label', (row) => {
  it('creates one membership for the joiner and syncs the team only when a project is linked', async () => {
    // A human who is not yet a participant (joining as INVITER would 409).
    currentUser.id = JOINER;
    joinerUserType = 'HUMAN';
    linkedProject = row.linkedProject;

    const res = await request(buildApp()).post('/api/rooms/room-1/join').send({});

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.syncedProjectId).toBe(row.syncedProjectId);
    expect(res.body.teamSynced).toBe(row.teamSynced);

    // Exactly one room membership is created for the joiner, as a MEMBER.
    expect(roomCreate).toHaveBeenCalledTimes(1);
    expect(roomCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: JOINER, roomId: 'room-1', role: 'MEMBER' }),
      }),
    );
    // A human joiner is never routed through the agent visibility lookup.
    expect(tokenFindFirst).not.toHaveBeenCalled();

    // The team write is the outer boundary; when present its one call carries
    // the joiner's id and the linked project's id among the interpolated values.
    expect(executeRaw).toHaveBeenCalledTimes(row.writesTeam ? 1 : 0);
    if (row.writesTeam) {
      const values = interpolatedValues(executeRaw.mock.calls[0]);
      expect(values).toContain(JOINER);
      expect(values).toContain(PROJECT_ID);
    }
  });
});
