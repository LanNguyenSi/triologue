import prisma from "../lib/prisma";

/**
 * Shared visibility rule for adding an agent to a project team.
 *
 * The POST /api/projects/:id/team route used to add any user by id without
 * checking agent visibility, while both POST /api/projects/:id/team/invite
 * variants did check it; the rule lived twice as inline copies. It is now
 * this single function and every one of the three routes calls it, so a
 * foreign private agent can only be added when the requester may see it:
 * they created the agent, they are an admin, the agent token is public, or
 * its `sharedWith` list contains them. An agent without an active token is
 * refused with the same message the invite routes have always used.
 */

const AGENT_NOT_ACTIVE_ERROR = "Agent is not active";
const AGENT_NOT_VISIBLE_ERROR =
  "Agent is not visible to this project owner";

export interface AgentVisibilitySubject {
  id: string;
  userType: string;
}

export interface AgentVisibilityRequester {
  id: string;
  isAdmin?: boolean;
}

export type AgentVisibilityDecision =
  | { allowed: true }
  | { allowed: false; error: string };

/**
 * Decide whether `requester` may add `subject` to a project team.
 *
 * Humans are always allowed (the rule is an agent rule). For every other
 * userType the requester needs an active agent token of the subject to
 * relate to; without one the answer is the inactive error. With one: the
 * creator, an admin requester, a `public` token and a `shared` token whose
 * `sharedWith` list holds the requester are allowed; anything else is not.
 *
 * Returns the decision and the 403 message to answer with; it never throws,
 * so a route cannot turn a refusal into its 500 handler.
 */
export async function assertAgentVisibleTo(
  subject: AgentVisibilitySubject,
  requester: AgentVisibilityRequester,
): Promise<AgentVisibilityDecision> {
  if (subject.userType === "HUMAN") {
    return { allowed: true };
  }

  const token = await prisma.agentToken.findFirst({
    where: { userId: subject.id, isActive: true, status: "active" },
    select: { createdById: true, visibility: true, sharedWith: true },
  });

  if (!token) {
    return { allowed: false, error: AGENT_NOT_ACTIVE_ERROR };
  }

  const allowed =
    Boolean(requester.isAdmin) ||
    token.createdById === requester.id ||
    token.visibility === "public" ||
    (token.visibility === "shared" &&
      token.sharedWith.includes(requester.id));

  if (allowed) {
    return { allowed: true };
  }

  return { allowed: false, error: AGENT_NOT_VISIBLE_ERROR };
}
