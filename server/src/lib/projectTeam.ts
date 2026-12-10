import { PrismaClient, Project } from '@prisma/client';
import { checkAgentVisibility } from '../utils/agentVisibility';

/** A client that can run a raw statement: the root client or a transaction client. */
type RawExecutor = Pick<PrismaClient, '$executeRaw'>;
type ProjectReader = Pick<PrismaClient, 'project'>;

/** A client that can also locate a room's linked project by roomId. */
type ProjectRoomFinder = RawExecutor & {
  project: Pick<PrismaClient['project'], 'findFirst'>;
};

/** The user being added to a project team, as the visibility rule needs it. */
export interface TeamSyncMember {
  id: string;
  userType: string;
}

/** The user who triggered the team sync, whose agent visibility is checked. */
export interface TeamSyncRequester {
  id: string;
  isAdmin?: boolean;
}

/**
 * Add `userIds` to `projects.teamMemberIds`, atomically, in one UPDATE.
 *
 * A writer that reads the array and writes back a whole new one loses every
 * member another writer committed in between (READ COMMITTED lets both read
 * the old array). Here the new array is computed by the database from the
 * row version the UPDATE locks: the project row lock serialises concurrent
 * calls, and a call that waited re-evaluates the expression against the row
 * the previous one committed, so no member is dropped.
 *
 * The resulting array holds the owner first, then the stored members in their
 * stored order, then each id of `userIds` that was not present, in input order,
 * without duplicates. Empty ids are ignored. The row is written only when an
 * id is missing or the owner is absent; otherwise the statement matches no
 * row, which keeps no-op syncs from taking a row lock.
 *
 * Returns true when the row was changed. A project that does not exist
 * returns false, like a team that already has every id.
 *
 * A stored NULL array counts as empty (the column is nullable in the database
 * and Prisma reads NULL as an empty list). `unnest(NULL)` yields no rows, and
 * the COALESCE in the owner check makes the WHERE true for a NULL array (the
 * owner is not in an empty list), so no other NULL guard is needed.
 *
 * Callable with the root client or a transaction client. Lock order: this
 * statement takes the project row lock; a transaction that also touches the
 * linked room must lock the project row before the room row (see the room
 * delete route).
 */
export async function addProjectTeamMembers(
  db: RawExecutor,
  projectId: string,
  userIds: readonly string[],
): Promise<boolean> {
  const ids = Array.from(new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0)));
  const changed = await db.$executeRaw`
    UPDATE "projects" AS p
    SET "teamMemberIds" = ARRAY(
          SELECT s.id
          FROM (
            SELECT p."ownerId" AS id, 0 AS grp, 0::bigint AS ord
            UNION ALL
            SELECT e.id, 1, e.ord
            FROM unnest(p."teamMemberIds") WITH ORDINALITY AS e(id, ord)
            UNION ALL
            SELECT n.id, 2, n.ord
            FROM unnest(${ids}::text[]) WITH ORDINALITY AS n(id, ord)
          ) AS s
          GROUP BY s.id
          ORDER BY min(s.grp), min(s.ord)
        ),
        "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE p."id" = ${projectId}
      AND (
        NOT (p."teamMemberIds" @> ${ids}::text[])
        OR NOT (p."ownerId" = ANY(COALESCE(p."teamMemberIds", '{}')))
      )
  `;
  return changed > 0;
}

/**
 * `addProjectTeamMembers`, then the project row as it stands after the write
 * (null when the project does not exist). For callers that return the project.
 */
export async function addProjectTeamMembersAndLoad(
  db: RawExecutor & ProjectReader,
  projectId: string,
  userIds: readonly string[],
): Promise<Project | null> {
  await addProjectTeamMembers(db, projectId, userIds);
  return db.project.findUnique({ where: { id: projectId } });
}

/**
 * Add `member` to the project team of the project linked to `roomId`, gated by
 * agent visibility, in one shared step for the room join and room invite
 * routes.
 *
 * It returns null when the room has no linked project. Otherwise it runs the
 * same `checkAgentVisibility` the project-team invite routes use: a human is
 * always allowed, so a human join or invite writes the team with no extra
 * query; an agent the requester may not see (a foreign private agent, an agent
 * with no active token) is skipped, so the team is never written for a member
 * the requester cannot see, and the caller reports `teamSynced: false`. The
 * room membership itself is the caller's to create and is untouched here: the
 * operator decision is that a room invite still stands, only the team write is
 * withheld. Returns `teamSynced` true only when the team write added a member.
 */
export async function syncLinkedProjectTeam(
  db: ProjectRoomFinder,
  roomId: string,
  member: TeamSyncMember,
  requester: TeamSyncRequester,
): Promise<{ projectId: string; teamSynced: boolean } | null> {
  const linkedProject = await db.project.findFirst({
    where: { roomId },
    select: { id: true },
  });
  if (!linkedProject) return null;

  const visibility = await checkAgentVisibility(member, requester);
  if (!visibility.allowed) {
    return { projectId: linkedProject.id, teamSynced: false };
  }

  const teamSynced = await addProjectTeamMembers(db, linkedProject.id, [member.id]);
  return { projectId: linkedProject.id, teamSynced };
}
