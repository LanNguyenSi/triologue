import crypto from 'crypto';
import prisma from '../../lib/prisma';
import { logger } from '../../utils/logger';
import { isUniqueViolation } from './uniqueViolation';

export interface TeamsChannelMapping {
  teamsChannelId: string;
  trilogueRoomId: string;
  teamsTenantId: string;
}

export interface TeamsUserMapping {
  teamsUserId: string;
  trilogueUserId: string;
}

const userMappings = new Map<string, string>();

// The channel mappings live in Postgres and are read on every lookup, with no
// copy in memory: a room deletion (the foreign key cascades) and a changed
// tenant take effect at once, and a restart changes nothing.
const mappingSelect = { teamsChannelId: true, trilogueRoomId: true, teamsTenantId: true } as const;

// One atomic upsert on the channel id: parallel registrations of one channel
// never fail on the key, and the row that stays is one request as a whole.
// Returns false when the room is gone (foreign key violation).
export async function registerChannelMapping(
  teamsChannelId: string,
  trilogueRoomId: string,
  teamsTenantId: string,
): Promise<boolean> {
  try {
    await prisma.teamsChannelMapping.upsert({
      where: { teamsChannelId },
      create: { teamsChannelId, trilogueRoomId, teamsTenantId },
      update: { trilogueRoomId, teamsTenantId },
      select: { teamsChannelId: true },
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) return false;
    throw err;
  }
  logger.info(`[teams] Mapped channel ${teamsChannelId} -> room ${trilogueRoomId}`);
  return true;
}

function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2003';
}

export async function getChannelMapping(teamsChannelId: string): Promise<TeamsChannelMapping | null> {
  return prisma.teamsChannelMapping.findUnique({ where: { teamsChannelId }, select: mappingSelect });
}

export async function listChannelMappings(): Promise<TeamsChannelMapping[]> {
  return prisma.teamsChannelMapping.findMany({ select: mappingSelect, orderBy: { teamsChannelId: 'asc' } });
}

export async function removeChannelMapping(teamsChannelId: string): Promise<boolean> {
  const { count } = await prisma.teamsChannelMapping.deleteMany({ where: { teamsChannelId } });
  return count > 0;
}

// The guest's name is derived from the whole Teams user id, as received (Teams
// ids are case-sensitive, so nothing is trimmed or lower-cased): "teams_" plus
// the 64-character hex SHA-256, 70 characters in [a-z0-9_]. The registration
// rule allows 3 to 30 characters, so nobody can register a guest's name in
// advance, and the name has no character that is unsafe in a URL path.
function guestUsername(teamsUserId: string): string {
  return `teams_${crypto.createHash('sha256').update(teamsUserId, 'utf8').digest('hex')}`;
}

// An account stored under the guest name is used only when it is a guest as
// this module creates them: a HUMAN without a password hash. Anything else is
// never used and never modified by a Teams message.
async function findGuest(username: string): Promise<{ id: string } | 'not-a-guest' | null> {
  const row = await prisma.user.findFirst({
    where: { username },
    select: { id: true, userType: true, passwordHash: true },
  });
  if (!row) return null;
  if (row.userType !== 'HUMAN' || (row.passwordHash !== null && row.passwordHash !== undefined)) {
    return 'not-a-guest';
  }
  return { id: row.id };
}

// Returns the id of the guest for a Teams user, or null when the account that
// holds the guest name is not a guest (the caller refuses the activity).
// Several first messages of one sender arrive in parallel: the unique username
// decides, the loser of the insert uses the row that won. The cache is filled
// only with an id read from a stored guest.
export async function resolveTrilogueUser(teamsUserId: string, teamsDisplayName: string): Promise<string | null> {
  const cached = userMappings.get(teamsUserId);
  if (cached) return cached;

  const username = guestUsername(teamsUserId);
  const existing = await findGuest(username);
  if (existing === 'not-a-guest') return null;
  if (existing) {
    userMappings.set(teamsUserId, existing.id);
    return existing.id;
  }

  try {
    const guest = await prisma.user.create({
      data: {
        username,
        displayName: teamsDisplayName || 'Teams User',
        userType: 'HUMAN',
        isActive: true,
        canTriggerAI: false,
      },
      select: { id: true },
    });
    userMappings.set(teamsUserId, guest.id);
    logger.info(`[teams] Created guest user for Teams user ${teamsDisplayName}: ${guest.id}`);
    return guest.id;
  } catch (err) {
    if (!isUniqueViolation(err, ['username'])) throw err;
  }

  const winner = await findGuest(username);
  if (winner === 'not-a-guest') return null;
  if (!winner) {
    throw new Error('[teams] Guest user insert lost a race on the username but no row was found');
  }
  userMappings.set(teamsUserId, winner.id);
  return winner.id;
}
