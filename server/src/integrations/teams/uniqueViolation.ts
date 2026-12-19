// A lost insert race on a unique constraint is reported by Prisma as P2002 with
// the violated fields in `meta.target` (an array of field names, or a single
// constraint name). Only the violation of the constraint the caller expects is
// recognised: any other P2002 is a different problem and must reach the caller.
export function isUniqueViolation(err: unknown, fields: readonly string[]): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, meta } = err as { code?: unknown; meta?: { target?: unknown } };
  if (code !== 'P2002') return false;
  const target = meta?.target;
  if (Array.isArray(target)) {
    return target.length === fields.length && fields.every((field) => target.includes(field));
  }
  if (typeof target === 'string') {
    return fields.every((field) => target.includes(field));
  }
  return false;
}
