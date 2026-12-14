/**
 * Length-bound tests for the plugin module-runtime writers
 * (src/plugins/moduleRuntimeService.ts).
 *
 * New mocked file: the existing createOrReuseSyncedTask suite
 * (__tests__/createOrReuseSyncedTask.test.ts) is DB-gated and skips without
 * RUN_DB_TESTS, and no suite drives postModuleRunCard at all. Both
 * functions are exported and take their services as a parameter (their
 * only production caller forwards request text through exactly that
 * shape), so the rows below drive them with a mocked prisma and assert on
 * the write data, the outer boundary the write happens at.
 *
 * The rules under test (see the comments in moduleRuntimeService.ts):
 *   - createOrReuseSyncedTask stores Task.title at most 300 characters,
 *     surrogate-safe: a pair straddling the cut is dropped whole, a pair
 *     ending exactly at the cut is kept; a shorter title is stored
 *     byte-identical.
 *   - postModuleRunCard stores Message.content at most 10,000 characters
 *     and an aiContext card whose serialised form is at most 8,192. The
 *     summary is cut first (to the content bound, then, if the card is
 *     still over, to what the card leaves); only when even an empty
 *     summary would not fit are the details replaced by their serialisation
 *     cut under details.truncated, with the summary kept whole and the
 *     prefix as long as the card allows (one more character would break
 *     the bound, so the card ends within the cost of one character of the
 *     bound). Only a summary that alone overruns the bound is emptied. All
 *     cuts are surrogate-safe.
 *
 * Rows pin the regressions no existing test catches: an unbounded title or
 * summary reaching the write (long rows), an unconditional slice mangling
 * short text (byte-identical rows), a plain slice storing a lone surrogate
 * (emoji rows), details that push the card past the serialised bound even
 * with an empty summary (large-details rows), a summary-only cut that
 * replaces details when the summary alone suffices (small-details row),
 * and a cut that ignores JSON escaping of the stored details string
 * (quote-blob row), a details budget that counts the whole details
 * serialisation raw and empties the truncated prefix of an escape-heavy
 * blob (escape-heavy row), and a details cut that over-cuts escape-heavy
 * text (quotes, backslashes, control characters) or drops a summary the
 * card has room for (filled-card rows).
 */

import {
  createOrReuseSyncedTask,
  postModuleRunCard,
} from '../plugins/moduleRuntimeService';
import { hasLoneSurrogate } from '../utils/validation';

// Literals on purpose: importing the constants would let a changed bound
// shift the rows' own inputs and hide the change.
const TITLE_LIMIT = 300;
const CONTENT_LIMIT = 10000;
const AI_CONTEXT_LIMIT = 8192;
// The costliest single character of the kept details prefix once embedded:
// a quote or a backslash serialises as two characters (a surrogate pair is
// two units at the same cost).
const COSTLIEST_CHAR = 2;

// A card whose details were cut: the summary is kept whole, the card is
// within the bound and within the costliest character of it (so the
// prefix is the longest that fits), and nothing is a lone surrogate.
function expectFilledCard(aiContext: Record<string, unknown>, summary: string): void {
  const serialized = JSON.stringify(aiContext);
  expect(serialized.length).toBeLessThanOrEqual(AI_CONTEXT_LIMIT);
  expect(serialized.length).toBeGreaterThan(AI_CONTEXT_LIMIT - COSTLIEST_CHAR);
  expect(aiContext.summary).toBe(summary);
  const truncated = (aiContext.details as { truncated: unknown }).truncated;
  expect(typeof truncated).toBe('string');
  expect(truncated).not.toBe('');
  expect(hasLoneSurrogate(serialized)).toBe(false);
}

const services = {
  prisma: {
    user: { findUnique: jest.fn() },
    message: { create: jest.fn() },
    pluginTaskSync: { findUnique: jest.fn(), create: jest.fn() },
    task: { create: jest.fn() },
  },
  io: null,
} as unknown as Parameters<typeof createOrReuseSyncedTask>[0];

const prismaMock = services.prisma as unknown as {
  user: { findUnique: jest.Mock };
  message: { create: jest.Mock };
  pluginTaskSync: { findUnique: jest.Mock; create: jest.Mock };
  task: { create: jest.Mock };
};

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.pluginTaskSync.findUnique.mockResolvedValue(null);
  prismaMock.pluginTaskSync.create.mockResolvedValue({ id: 'sync-1' });
  prismaMock.task.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 'task-1', ...data }),
  );
  prismaMock.message.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: 'msg-1', ...data }),
  );
});

describe('createOrReuseSyncedTask: Task.title bound', () => {
  type TitleRow = { name: string; title: string; check: (stored: string) => void };

  const rows: TitleRow[] = [
    {
      name: 'stores a short title byte-identical',
      title: 'Screening-Kriterium: Lieferfrist 30 Tage',
      check: (stored) => expect(stored).toBe('Screening-Kriterium: Lieferfrist 30 Tage'),
    },
    {
      name: 'cuts a title of 301 characters to exactly 300',
      title: 'x'.repeat(TITLE_LIMIT + 1),
      check: (stored) => {
        expect(stored).toBe('x'.repeat(TITLE_LIMIT));
        expect(stored).toHaveLength(TITLE_LIMIT);
      },
    },
    {
      name: 'drops a surrogate pair straddling the 300 cut whole',
      title: `${'m'.repeat(TITLE_LIMIT - 1)}\u{1F600}${'p'.repeat(10)}`,
      check: (stored) => {
        expect(stored).toBe('m'.repeat(TITLE_LIMIT - 1));
        expect(stored.length).toBeLessThanOrEqual(TITLE_LIMIT);
        expect(hasLoneSurrogate(stored)).toBe(false);
      },
    },
    {
      name: 'keeps a surrogate pair that ends exactly at the 300 cut',
      title: `${'m'.repeat(TITLE_LIMIT - 2)}\u{1F600}${'p'.repeat(10)}`,
      check: (stored) => {
        expect(stored).toBe(`${'m'.repeat(TITLE_LIMIT - 2)}\u{1F600}`);
        expect(stored).toHaveLength(TITLE_LIMIT);
        expect(hasLoneSurrogate(stored)).toBe(false);
      },
    },
  ];

  it.each(rows)('$name', async ({ title, check }) => {
    await createOrReuseSyncedTask(services, {
      projectId: 'project-1',
      roomId: 'room-1',
      moduleRunId: 'run-1',
      syncKey: 'sync-1',
      title,
      assignedTo: 'user-1',
    });

    const data = prismaMock.task.create.mock.calls[0][0].data as { title: string };
    check(data.title);
  });
});

describe('postModuleRunCard: Message.content and aiContext bounds', () => {
  const PREFIX = '✅ [sales-workbench/screening] ';

  type CardRow = {
    name: string;
    summary: string;
    details?: Record<string, unknown>;
    check: (content: string, aiContext: Record<string, unknown>) => void;
  };

  const rows: CardRow[] = [
    {
      name: 'keeps a short summary byte-identical in content and aiContext',
      summary: 'Screening abgeschlossen',
      details: { note: 'fixed text' },
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}Screening abgeschlossen`);
        expect(aiContext.summary).toBe('Screening abgeschlossen');
        expect(aiContext.details).toEqual({ note: 'fixed text' });
      },
    },
    {
      name: 'cuts a 20,000-character summary to the content bound and the card bound',
      summary: 'x'.repeat(20000),
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}${'x'.repeat(CONTENT_LIMIT - PREFIX.length)}`);
        expect(content).toHaveLength(CONTENT_LIMIT);
        const serialized = JSON.stringify(aiContext);
        expect(serialized.length).toBeLessThanOrEqual(AI_CONTEXT_LIMIT);
        // The cut is measured, not a hard cap: the card sits at its bound.
        expect(serialized.length).toBeGreaterThan(AI_CONTEXT_LIMIT - 200);
        // The content keeps its own (larger) cut.
        expect((aiContext.summary as string).length).toBeLessThan(
          CONTENT_LIMIT - PREFIX.length,
        );
        expect(aiContext.details).toEqual({});
      },
    },
    {
      name: 'cuts the summary, not the details, when the summary alone is over',
      summary: 'y'.repeat(20000),
      details: { note: 'fixed text' },
      check: (content, aiContext) => {
        expect(content).toHaveLength(CONTENT_LIMIT);
        expect(JSON.stringify(aiContext).length).toBeLessThanOrEqual(AI_CONTEXT_LIMIT);
        expect(aiContext.summary).not.toBe('');
        expect(aiContext.details).toEqual({ note: 'fixed text' });
      },
    },
    {
      name: 'keeps a short summary byte-identical in content when details are large',
      summary: 'ok',
      details: { blob: 'z'.repeat(9000) },
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}ok`);
        expect(JSON.stringify(aiContext).length).toBeLessThanOrEqual(AI_CONTEXT_LIMIT);
      },
    },
    {
      name: 'truncates details and keeps the summary when the card is over only because of the details',
      summary: 'Screening abgeschlossen',
      details: { blob: 'z'.repeat(9000) },
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}Screening abgeschlossen`);
        expectFilledCard(aiContext, 'Screening abgeschlossen');
      },
    },
    {
      name: 'keeps a non-empty truncated prefix when half of the details escape',
      summary: 'Screening abgeschlossen',
      // Half of the blob serialises as \" and \" escapes again once embedded,
      // so the raw-character budget is well under the details' length while
      // the kept prefix still fills the card: a budget taken from the whole
      // details serialisation would leave no room and empty the prefix.
      details: { blob: 'a"'.repeat(20000) },
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}Screening abgeschlossen`);
        expectFilledCard(aiContext, 'Screening abgeschlossen');
      },
    },
    {
      name: 'fills the card to its bound with backslash-heavy details',
      summary: 'Screening abgeschlossen',
      // Each backslash serialises as two characters in the details, and
      // again as two when the prefix is embedded.
      details: { blob: '\\'.repeat(20000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'Screening abgeschlossen'),
    },
    {
      name: 'fills the card to its bound with control-character details',
      summary: 'Screening abgeschlossen',
      details: { blob: '\u0001\n\t'.repeat(10000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'Screening abgeschlossen'),
    },
    {
      name: 'fills the card to its bound with details of mixed escapes and plain text',
      summary: 'Screening abgeschlossen',
      details: { blob: 'ab"\\c\u0002'.repeat(4000), other: ['x"y'.repeat(2000)] },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'Screening abgeschlossen'),
    },
    {
      name: 'keeps a medium summary whole and fills the rest with details',
      summary: 'm'.repeat(3000),
      details: { blob: 'z"'.repeat(9000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'm'.repeat(3000)),
    },
    {
      name: 'keeps a summary with an escape-heavy text whole when details are cut',
      summary: 'say "hi" \\ \n'.repeat(100),
      details: { blob: 'z'.repeat(9000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'say "hi" \\ \n'.repeat(100)),
    },
    {
      name: 'keeps a surrogate pair whole or drops it at the details cut, for either parity',
      summary: 'ok',
      details: { blob: '\u{1F600}'.repeat(6000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'ok'),
    },
    {
      name: 'keeps a surrogate pair whole or drops it at the details cut, other parity',
      summary: 'o',
      details: { blob: '\u{1F600}'.repeat(6000) },
      check: (_content, aiContext) => expectFilledCard(aiContext, 'o'),
    },
    {
      name: 'empties a summary that alone overruns the bound and gives the details the room',
      summary: 'x'.repeat(20000),
      details: { blob: 'z'.repeat(9000) },
      check: (content, aiContext) => {
        expect(content).toHaveLength(CONTENT_LIMIT);
        expectFilledCard(aiContext, '');
      },
    },
    {
      name: 'bounds details whose serialisation escapes past the first cut',
      summary: 'ok',
      // Half the serialised details escape (\"), so a raw-length budget alone
      // leaves the card over the bound: the re-check after embedding closes it.
      details: { blob: '"'.repeat(4000) },
      check: (content, aiContext) => {
        expect(content).toBe(`${PREFIX}ok`);
        expectFilledCard(aiContext, 'ok');
      },
    },
    {
      name: 'keeps an emoji that straddles the content cut whole',
      summary: `${'q'.repeat(CONTENT_LIMIT - PREFIX.length - 1)}\u{1F600}${'r'.repeat(1000)}`,
      check: (content, aiContext) => {
        expect(content.length).toBeLessThanOrEqual(CONTENT_LIMIT);
        expect(hasLoneSurrogate(content)).toBe(false);
        expect(JSON.stringify(aiContext).length).toBeLessThanOrEqual(AI_CONTEXT_LIMIT);
        expect(hasLoneSurrogate(JSON.stringify(aiContext))).toBe(false);
      },
    },
  ];

  it.each(rows)('$name', async ({ summary, details, check }) => {
    await postModuleRunCard(services, {
      roomId: 'room-1',
      startedBy: 'user-1',
      pluginId: 'sales-workbench',
      moduleKey: 'screening',
      runId: 'run-1',
      moduleInstanceId: 'instance-1',
      status: 'completed',
      summary,
      ...(details ? { details } : {}),
    });

    const data = prismaMock.message.create.mock.calls[0][0].data as {
      content: string;
      aiContext: Record<string, unknown>;
    };
    check(data.content, data.aiContext);
  });
});
