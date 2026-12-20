import prisma from '../../lib/prisma';
import { logger } from '../../utils/logger';
import { MAX_MESSAGE_CONTENT_LENGTH } from '../../utils/validation';
import { getChannelMapping, resolveTrilogueUser } from './teamsMapping';
import { isUniqueViolation } from './uniqueViolation';

// Bot Framework never retries a 200, so an over-long Teams text is cut to the
// shared message bound instead of refused: the stored string ends with the
// marker and is exactly the bound long, and a surrogate pair straddling the
// cut is dropped whole rather than stored as a lone surrogate Prisma cannot
// serialise (the string is then one character shorter than the bound).
const TRUNCATION_MARKER = '\n\n[truncated]';

function boundTeamsText(text: string): string {
  if (text.length <= MAX_MESSAGE_CONTENT_LENGTH) return text;
  let head = text.slice(0, MAX_MESSAGE_CONTENT_LENGTH - TRUNCATION_MARKER.length);
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  return head + TRUNCATION_MARKER;
}

// Tenant ids are GUIDs, compared without regard to letter case or surrounding
// whitespace. An empty or non-string id on either side never matches.
function sameTenant(registered: unknown, received: unknown): boolean {
  if (typeof registered !== 'string' || typeof received !== 'string') return false;
  const a = registered.trim().toLowerCase();
  const b = received.trim().toLowerCase();
  return a !== '' && a === b;
}

// The received tenant id is request data and reaches the log (behind the
// webhook secret): control and format characters, which include every line
// break, are replaced and the value is cut, so it can neither forge a log line
// nor flood one. A value that is not a non-empty string is described, never
// printed.
const MAX_LOGGED_TENANT_LENGTH = 64;

function describeReceivedTenant(received: unknown): string {
  if (typeof received !== 'string') return `the activity carried a tenant id of type ${typeof received}`;
  const printable = received.trim().replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
  if (printable === '') return 'the activity carried no tenant id';
  const chars = Array.from(printable);
  const bounded = chars.length > MAX_LOGGED_TENANT_LENGTH
    ? `${chars.slice(0, MAX_LOGGED_TENANT_LENGTH).join('')}...`
    : printable;
  return `received tenant id "${bounded}"`;
}

export async function handleTeamsMessage(activity: {
  channelId: string;
  from: { id: string; name: string };
  text: string;
  tenantId: string;
}): Promise<void> {
  // Invariant: no row is written unless the activity's tenant is the one
  // registered for its channel and its sender id is not empty. This is the one
  // place that enforces it, before the sender is resolved.
  const mapping = await getChannelMapping(activity.channelId);
  if (!mapping) {
    logger.warn(`[teams] No mapping for Teams channel ${activity.channelId}`);
    return;
  }
  if (!sameTenant(mapping.teamsTenantId, activity.tenantId)) {
    logger.warn(
      `[teams] Tenant of the activity does not match the tenant registered for Teams channel ${activity.channelId}: ${describeReceivedTenant(activity.tenantId)}: activity refused`,
    );
    return;
  }
  if (typeof activity.from?.id !== 'string' || activity.from.id.trim() === '') {
    logger.warn(`[teams] Activity for Teams channel ${activity.channelId} has no sender id: activity refused`);
    return;
  }
  const roomId = mapping.trilogueRoomId;

  const senderId = await resolveTrilogueUser(activity.from.id, activity.from.name);
  if (senderId === null) {
    logger.warn(`[teams] The account stored under the guest name of the sender of Teams channel ${activity.channelId} is not a guest account: activity refused`);
    return;
  }

  const participation = await prisma.roomParticipant.findUnique({
    where: { userId_roomId: { userId: senderId, roomId } },
  });
  if (!participation) {
    try {
      await prisma.roomParticipant.create({
        data: { userId: senderId, roomId, role: 'MEMBER' },
      });
    } catch (err) {
      // Parallel first messages of one sender all see no participation: the
      // unique (user, room) pair decides and the loser uses the row that won.
      if (!isUniqueViolation(err, ['userId', 'roomId'])) throw err;
      const winner = await prisma.roomParticipant.findUnique({
        where: { userId_roomId: { userId: senderId, roomId } },
      });
      if (!winner) throw err;
    }
  }

  // message-writer: bounded here (boundTeamsText cuts the caller text to the shared bound)
  const content = boundTeamsText(activity.text);
  if (content !== activity.text) {
    logger.warn(
      `[teams] Message from ${activity.from.name} is ${activity.text.length} characters, over the ${MAX_MESSAGE_CONTENT_LENGTH}-character bound: stored truncated`,
    );
  }

  await prisma.message.create({
    data: {
      content,
      senderId,
      roomId,
      messageType: 'TEXT',
    },
  });

  await prisma.room.update({
    where: { id: roomId },
    data: { lastActivity: new Date(), messageCount: { increment: 1 } },
  });

  logger.info(`[teams] Synced message from ${activity.from.name} to room ${roomId}`);
}
