/**
 * Class closure for every Message.content writer (tracker follow-up of the
 * BYOA HTTP bound).
 *
 * Each `message.create(` in the server source is a way to store message
 * content, so the set of files holding one is pinned here with its
 * classification:
 *
 *   - bounded here: the site bounds its own caller text (upload caption,
 *     connector approvalReason, Teams truncation, sales handoff note,
 *     module-runtime run-card summary)
 *   - bounded by the shared check: validateMessageContent (utils/validation)
 *     runs on the content before the write
 *   - system-generated: the content is built by the server from fixed texts
 *     and identifiers, not from a caller string
 *
 * The `bounded here` sites carry a one-line `message-writer:` comment naming
 * their classification; the other files carry their classification in this
 * table only, so sources this task must not touch stay untouched.
 *
 * The same inventory is kept for the daily mention quota: every file that
 * emits `message:new` is classified as quota-checked (it calls
 * applyMentionQuota before the write) or exempt because its sender is an
 * agent or the system, which the quota never bills (only human senders are).
 * A new emitter makes the emitter assertion fail until it is classified.
 *
 * A new writer makes the first assertion fail; whoever adds it bounds the
 * content (or records why no bound applies), records the classification here
 * and, for a site that bounds its own caller text, adds the comment too.
 */

import fs from 'fs';
import path from 'path';

const SRC_DIR = path.resolve(__dirname, '..');
const WRITE_MARKER = 'message.create(';

type Classification = 'bounded here' | 'bounded by the shared check' | 'system-generated';

const EXPECTED_WRITERS: Record<string, Classification> = {
  'connectors/proxy.ts': 'bounded here',
  'integrations/teams/teamsSync.ts': 'bounded here',
  'plugins/builtin/salesWorkbenchPlugin.ts': 'bounded here',
  'plugins/moduleRuntimeService.ts': 'bounded here',
  'routes/agents.ts': 'bounded by the shared check',
  'routes/batch.ts': 'bounded by the shared check',
  'routes/upload.ts': 'bounded here',
  'services/resultRouterService.ts': 'system-generated',
  'services/socketService.ts': 'bounded by the shared check',
};

/** Every non-test .ts file under SRC_DIR, as POSIX paths relative to it. */
function sourceFiles(dir: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      // Test harnesses call message.create on mocked clients; they are not
      // writers and must not join the pinned set.
      if (entry.name === '__tests__') continue;
      found.push(...sourceFiles(path.join(dir, entry.name), relative));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      found.push(relative);
    }
  }
  return found;
}

const writerFiles = (files: string[]): string[] =>
  files
    .filter((relative) => fs.readFileSync(path.join(SRC_DIR, relative), 'utf8').includes(WRITE_MARKER))
    .sort();

describe('message.content writers', () => {
  it('pins the exact set of files that hold a message.create call', () => {
    expect(writerFiles(sourceFiles(SRC_DIR))).toEqual(Object.keys(EXPECTED_WRITERS).sort());
  });

  it.each(Object.entries(EXPECTED_WRITERS))(
    '%s holds exactly one message.create and is classified',
    (relative, classification) => {
      const content = fs.readFileSync(path.join(SRC_DIR, relative), 'utf8');
      expect(content.split(WRITE_MARKER).length - 1).toBe(1);
      if (classification !== 'bounded here') return;
      // Only the sites classified as bounding their own caller text carry
      // the comment, in the files that may be edited for it: a standalone
      // comment line or a trailing comment on the write's own line, so a
      // file whose cited lines are pinned elsewhere in the knowledge bundle
      // does not have to move its numbers.
      const markerLines = content
        .split('\n')
        .filter((line) => line.includes('//') && line.includes('message-writer: '));
      expect(markerLines).toHaveLength(1);
      expect(markerLines[0]).toContain(`message-writer: ${classification}`);
    },
  );
});

type QuotaClassification =
  | 'quota-checked'
  | 'agent sender'
  | 'system sender'
  | 'human sender, unbilled';

// A human can reach the first three files. The agent and system emitters write
// as an agent or as the system, never as a human, so the human-only quota does
// not apply to them. Two exceptions to read with care:
// - salesWorkbenchPlugin and moduleRuntimeService write as the gateway system
//   user, but fall back to the human (releasedBy, startedBy) when that user
//   row is missing, so "system sender" holds only while the row exists.
// - resultRouterService writes the task status summary with the human who
//   changed the status as sender. That path is not billed (an open gap, kept
//   visible here instead of being labelled as a system sender).
const EXPECTED_EMITTERS: Record<string, QuotaClassification> = {
  'connectors/proxy.ts': 'agent sender',
  'plugins/builtin/salesWorkbenchPlugin.ts': 'system sender',
  'plugins/moduleRuntimeService.ts': 'system sender',
  'routes/agents.ts': 'agent sender',
  'routes/batch.ts': 'quota-checked',
  'routes/upload.ts': 'quota-checked',
  'services/resultRouterService.ts': 'human sender, unbilled',
  'services/socketService.ts': 'quota-checked',
};

// message:new emits per file. A quota-checked file bills one send path; a
// second emit there would be a second path that nothing bills.
const EXPECTED_EMIT_COUNT: Record<string, number> = {
  'routes/batch.ts': 1,
  'routes/upload.ts': 1,
  'services/socketService.ts': 1,
};

const EMIT_MARKERS = ["'message:new'", '"message:new"'];
const QUOTA_CALL = 'applyMentionQuota(';

describe('message:new emitters and the daily mention quota', () => {
  it('pins the exact set of files that emit message:new', () => {
    const emitters = sourceFiles(SRC_DIR)
      .filter((relative) => {
        const content = fs.readFileSync(path.join(SRC_DIR, relative), 'utf8');
        return EMIT_MARKERS.some((marker) => content.includes(marker));
      })
      .sort();
    expect(emitters).toEqual(Object.keys(EXPECTED_EMITTERS).sort());
  });

  it.each(Object.entries(EXPECTED_EMITTERS))('%s is %s', (relative, classification) => {
    const content = fs.readFileSync(path.join(SRC_DIR, relative), 'utf8');
    // A quota-checked file calls the shared helper; an exempt one must not
    // claim to (a stale classification would hide a writer that dropped it).
    expect(content.includes(QUOTA_CALL)).toBe(classification === 'quota-checked');
  });
});

describe('quota-checked files emit message:new once', () => {
  it.each(Object.entries(EXPECTED_EMIT_COUNT))('%s emits %i time(s)', (relative, count) => {
    const content = fs.readFileSync(path.join(SRC_DIR, relative), 'utf8');
    const emits = EMIT_MARKERS.reduce((sum, marker) => sum + content.split(marker).length - 1, 0);
    expect(emits).toBe(count);
  });
});
