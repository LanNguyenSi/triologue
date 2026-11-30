/**
 * Class closure for every Message.content writer (tracker follow-up of the
 * BYOA HTTP bound).
 *
 * Each `message.create(` in the server source is a way to store message
 * content, so the set of files holding one is pinned here with its
 * classification:
 *
 *   - bounded here: the site bounds its own caller text (upload caption,
 *     connector approvalReason, Teams truncation, sales handoff note)
 *   - bounded by the shared check: validateMessageContent (utils/validation)
 *     runs on the content before the write
 *   - system-generated: the content is built by the server from fixed texts
 *     and identifiers, not from a caller string
 *
 * The `bounded here` sites carry a one-line `message-writer:` comment naming
 * their classification; the other files carry their classification in this
 * table only, so sources this task must not touch stay untouched.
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
  'plugins/moduleRuntimeService.ts': 'system-generated',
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
      // Only the four sites that bound their own caller text carry the
      // comment, in the files that may be edited for it: a standalone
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
