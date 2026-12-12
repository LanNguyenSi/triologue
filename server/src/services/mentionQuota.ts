import type { PrismaClient } from '@prisma/client';
import { consumeMention } from './mentionLimiter';
import { mentionsHandle } from '../utils/mentions';

/**
 * The daily mention quota for one message, applied by every path a human can
 * send a message through (socket message:send, POST /api/batch/messages, the
 * upload caption and the task status summary of resultRouterService) before the
 * message is written.
 *
 * Only HUMAN senders are billed. A message costs one credit iff it mentions,
 * by the shared mention rule (mentionsHandle, the one the agent gateway uses
 * to dispatch the agent), an active agent that sits in the room and is
 * neither the sender's own (own agents are the sender's own cost) nor
 * quota-exempt (for example a local LLM agent). The credit itself lives in
 * mentionLimiter (one Redis counter per user and UTC day, fail-open when
 * Redis is unreachable).
 */

export type MentionQuotaResult =
  /**
   * The message may be written. `warning` is set when this message reached
   * the warning threshold, so the caller can tell the sender.
   */
  | {
      allowed: true;
      warning?: { current: number; limit: number; remaining: number };
    }
  /** The daily limit is spent: the caller must not write the message. */
  | { allowed: false; current: number; limit: number };

export interface MentionQuotaInput {
  senderId: string;
  senderUserType: string;
  roomId: string;
  content: string;
}

export async function applyMentionQuota(
  db: Pick<PrismaClient, 'agentToken'>,
  input: MentionQuotaInput,
): Promise<MentionQuotaResult> {
  if (input.senderUserType !== 'HUMAN') return { allowed: true };

  // Load all active agents in the room
  const activeAgents = await db.agentToken.findMany({
    where: {
      isActive: true,
      status: 'active',
      agentUser: {
        participations: { some: { roomId: input.roomId } },
      },
    },
    select: { mentionKey: true, createdById: true, quotaExempt: true, agentUser: { select: { username: true } } },
  });

  const hasBillableMention = activeAgents.some(
    (agent) =>
      (mentionsHandle(input.content, agent.mentionKey) ||
        mentionsHandle(input.content, agent.agentUser.username)) &&
      agent.createdById !== input.senderId &&
      !agent.quotaExempt,
  );
  if (!hasBillableMention) return { allowed: true };

  const limitCheck = await consumeMention(input.senderId);
  if (!limitCheck.allowed) {
    return { allowed: false, current: limitCheck.current, limit: limitCheck.limit };
  }
  if (limitCheck.needsWarning) {
    return {
      allowed: true,
      warning: {
        current: limitCheck.current,
        limit: limitCheck.limit,
        remaining: limitCheck.limit - limitCheck.current,
      },
    };
  }
  return { allowed: true };
}
