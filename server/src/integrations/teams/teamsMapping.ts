import crypto from 'crypto';
import prisma from '../../lib/prisma';
import { logger } from '../../utils/logger';

export interface TeamsChannelMapping {
  teamsChannelId: string;
  trilogueRoomId: string;
  teamsTenantId: string;
}

export interface TeamsUserMapping {
  teamsUserId: string;
  trilogueUserId: string;
}

const channelMappings = new Map<string, TeamsChannelMapping>();
const userMappings = new Map<string, string>();

export function registerChannelMapping(teamsChannelId: string, trilogueRoomId: string, teamsTenantId: string): void {
  channelMappings.set(teamsChannelId, { teamsChannelId, trilogueRoomId, teamsTenantId });
  logger.info(`[teams] Mapped channel ${teamsChannelId} -> room ${trilogueRoomId}`);
}

export function getChannelMapping(teamsChannelId: string): TeamsChannelMapping | null {
  return channelMappings.get(teamsChannelId) ?? null;
}

export function listChannelMappings(): TeamsChannelMapping[] {
  return Array.from(channelMappings.values());
}

export function removeChannelMapping(teamsChannelId: string): boolean {
  return channelMappings.delete(teamsChannelId);
}

// The guest's name is derived from the whole Teams user id, as received (Teams
// ids are case-sensitive, so nothing is trimmed or lower-cased): "teams_" plus
// the 64-character hex SHA-256, 70 characters in [a-z0-9_]. The registration
// rule allows 3 to 30 characters, so nobody can register a guest's name in
// advance, and the name has no character that is unsafe in a URL path.
function guestUsername(teamsUserId: string): string {
  return `teams_${crypto.createHash('sha256').update(teamsUserId, 'utf8').digest('hex')}`;
}

export async function resolveTrilogueUser(teamsUserId: string, teamsDisplayName: string): Promise<string> {
  const cached = userMappings.get(teamsUserId);
  if (cached) return cached;

  const username = guestUsername(teamsUserId);
  const existing = await prisma.user.findFirst({
    where: { username },
    select: { id: true },
  });

  if (existing) {
    userMappings.set(teamsUserId, existing.id);
    return existing.id;
  }

  const guest = await prisma.user.create({
    data: {
      username,
      displayName: teamsDisplayName || 'Teams User',
      userType: 'HUMAN',
      isActive: true,
      canTriggerAI: false,
    },
  });

  userMappings.set(teamsUserId, guest.id);
  logger.info(`[teams] Created guest user for Teams user ${teamsDisplayName}: ${guest.id}`);
  return guest.id;
}
