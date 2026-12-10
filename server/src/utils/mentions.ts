/**
 * The one rule for "is this handle mentioned in this text", shared in wording
 * and test table with the agent gateway that dispatches the agents.
 *
 * A handle H is mentioned in content C iff C, compared case-insensitively,
 * contains `@H` where
 *   1. the character before `@` is the start of C or is not one of
 *      `[A-Za-z0-9_.-]` (so `x@abc.de` mentions nobody), and
 *   2. the character after H is the end of C or is not one of `[A-Za-z0-9_]`
 *      (so `@trilogue` is not `@tri`, while `@helper.` and `(@helper)` are
 *      `@helper`).
 */
export function mentionsHandle(content: string, handle: string): boolean {
  if (!handle) return false;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_.-])@${escaped}(?![A-Za-z0-9_])`, 'i').test(content);
}
