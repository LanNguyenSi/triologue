/**
 * Content bound tests for src/integrations/teams/teamsSync.ts.
 *
 * handleTeamsMessage stores the Bot Framework text as Message.content, so an
 * over-long text is cut to the shared message bound (the Teams webhook always
 * answers 200, so Bot Framework never retries and a refusal would drop the
 * message without an answer to the sender):
 *
 *   - text of at most 10,000 characters is stored unchanged
 *   - longer text is stored as exactly 10,000 characters ending with the
 *     visible "\n\n[truncated]" marker
 *   - a surrogate pair straddling the cut is dropped whole, so the stored
 *     string never holds a lone surrogate Prisma cannot serialise; a pair
 *     that ends exactly at the cut is kept whole at the exact bound
 *   - the warn log names the original length, never the content
 *
 * Mutation-check intent: remove the cut and the 10,001 test stores 10,001
 * characters; drop the marker and the endsWith assertion goes red; remove the
 * surrogate guard and the emoji test stores a lone surrogate.
 */

jest.mock('../../lib/prisma', () => ({
  __esModule: true,
  default: {
    roomParticipant: { findUnique: jest.fn(), create: jest.fn() },
    message: { create: jest.fn() },
    room: { update: jest.fn() },
  },
}));

jest.mock('./teamsMapping', () => ({
  getChannelMapping: jest.fn(async () => ({
    teamsChannelId: 'channel-1',
    trilogueRoomId: 'room-1',
    teamsTenantId: 'tenant-1',
  })),
  resolveTrilogueUser: jest.fn(async () => 'user-1'),
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import prisma from '../../lib/prisma';
import { logger } from '../../utils/logger';
import { hasLoneSurrogate } from '../../utils/validation';
import { handleTeamsMessage } from './teamsSync';

const prismaMock = prisma as unknown as {
  roomParticipant: { findUnique: jest.Mock; create: jest.Mock };
  message: { create: jest.Mock };
  room: { update: jest.Mock };
};
const loggerMock = logger as unknown as { info: jest.Mock; warn: jest.Mock; error: jest.Mock };

const BOUND = 10000;
const MARKER = '\n\n[truncated]';

const activity = (text: string) => ({
  channelId: 'channel-1',
  from: { id: 'teams-user-1', name: 'Tester' },
  text,
  tenantId: 'tenant-1',
});

const storedContent = (): string =>
  prismaMock.message.create.mock.calls[0][0].data.content;

beforeEach(() => {
  jest.clearAllMocks();
  prismaMock.roomParticipant.findUnique.mockResolvedValue({ userId: 'user-1', roomId: 'room-1' });
  prismaMock.roomParticipant.create.mockResolvedValue({});
  prismaMock.message.create.mockResolvedValue({ id: 'msg-1' });
  prismaMock.room.update.mockResolvedValue({});
});

describe('handleTeamsMessage: content bound', () => {
  it('stores a text of exactly 10,000 characters unchanged', async () => {
    const text = 'a'.repeat(BOUND);

    await handleTeamsMessage(activity(text));

    expect(storedContent()).toBe(text);
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it('cuts a text of 10,001 characters to exactly 10,000 ending with the marker', async () => {
    // Mutation target: remove the cut → the stored content is 10,001 long and
    // carries no marker.
    const text = 'b'.repeat(BOUND + 1);

    await handleTeamsMessage(activity(text));

    const content = storedContent();
    expect(content).toHaveLength(BOUND);
    expect(content.endsWith(MARKER)).toBe(true);
  });

  it('cuts a text of 50,000 characters to exactly 10,000 ending with the marker', async () => {
    const text = 'c'.repeat(50000);

    await handleTeamsMessage(activity(text));

    const content = storedContent();
    expect(content).toHaveLength(BOUND);
    expect(content.endsWith(MARKER)).toBe(true);
    expect(content.startsWith('c'.repeat(BOUND - MARKER.length))).toBe(true);
  });

  it('never splits a surrogate pair straddling the cut', async () => {
    // An astral emoji occupies two UTF-16 code units, so the pair at
    // CUT-1/CUT straddles the cut (the head keeps units 0..CUT-1).
    const cut = BOUND - MARKER.length;
    const text = `${'d'.repeat(cut - 1)}\u{1F600}${'e'.repeat(30)}`;

    await handleTeamsMessage(activity(text));

    const content = storedContent();
    expect(hasLoneSurrogate(content)).toBe(false);
    expect(content.endsWith(MARKER)).toBe(true);
    expect(content.length).toBeLessThanOrEqual(BOUND);
    // The kept head stops before the pair: text.slice(0, cut - 1) keeps the
    // pair out, the plain slice(0, cut) would end on the lone high surrogate.
    expect(content.slice(0, content.length - MARKER.length)).toBe(text.slice(0, cut - 1));
  });

  it('keeps a surrogate pair that ends exactly at the cut whole at the exact bound', async () => {
    // The pair occupies units CUT-2 and CUT-1, so the head slice(0, CUT)
    // ends on the low surrogate of a complete pair: the guard must not back
    // off, and the stored string is exactly the bound long.
    const cut = BOUND - MARKER.length;
    const text = `${'d'.repeat(cut - 2)}\u{1F600}${'e'.repeat(30)}`;

    await handleTeamsMessage(activity(text));

    const content = storedContent();
    expect(content).toHaveLength(BOUND);
    expect(content.endsWith(MARKER)).toBe(true);
    expect(hasLoneSurrogate(content)).toBe(false);
    expect(content).toContain('\u{1F600}');
    expect(content.slice(0, cut)).toBe(text.slice(0, cut));
  });

  it('logs the original length on the warn, never the content', async () => {
    const sentinel = 'SENTINEL-CONTENT-MUST-NOT-BE-LOGGED';
    const text = `${sentinel}${'f'.repeat(50000 - sentinel.length)}`;

    await handleTeamsMessage(activity(text));

    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    const logged = String(loggerMock.warn.mock.calls[0][0]);
    expect(logged).toContain('50000');
    expect(logged).not.toContain(sentinel);
    expect(logged).not.toContain('f'.repeat(20));
  });
});
