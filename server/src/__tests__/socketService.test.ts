/**
 * Security tests for src/services/socketService.ts — HIGH gap coverage
 *
 * Guards tested in socketHandler:
 *   1. io.use auth middleware accepts a valid JWT token.
 *   2. io.use auth middleware rejects a missing token (error with descriptive message).
 *   3. io.use auth middleware rejects an invalid/malformed JWT token.
 *   4. BYOA agent tokens (byoa_ prefix) are NOT accepted by the socket auth
 *      (JWT-only path — current behavior, not changed here).
 *   5. On connection, only pre-authorized rooms are joined.
 *   6. message:send re-checks room membership before creating a message.
 *   7. room:join checks membership before socket.join().
 *   8. typing:start / typing:stop only write and broadcast for a
 *      participant of a plain (non-empty, non-"user:") room id.
 *   9. reaction:add loads the message first, requires membership of its
 *      room, and accepts only a short non-empty emoji string.
 *  10. Any error in the async connection setup (after the session re-check
 *      too) is logged once and disconnects the socket, with no unhandled
 *      rejection.
 *
 * Mutation-check intent:
 *   - Remove the token presence check in io.use → missing-token test fails
 *     (next would be called without error).
 *   - Remove the jwt.verify call → invalid-token test fails.
 *   - Remove the `!participation` guard in message:send → non-member can
 *     emit messages (no error emitted back to socket).
 *   - Make isRoomParticipant always return true → the typing and reaction
 *     non-participant tests fail.
 *   - Remove the `user:` refusal in isRoomParticipant → the `user:` typing
 *     tests fail.
 *   - Remove the emoji length bound in reaction:add → the too-long-emoji
 *     test fails.
 *   - Drop the message lookup in reaction:add → the unknown-message test
 *     fails (the upsert runs before anything is known about the message).
 */

jest.mock('../lib/prisma', () => {
  const prismaMock: Record<string, unknown> = {
    user: { findUnique: jest.fn(), update: jest.fn() },
    roomParticipant: { findMany: jest.fn(), findUnique: jest.fn() },
    agentToken: { findMany: jest.fn() },
    message: { create: jest.fn(), findUnique: jest.fn() },
    room: { update: jest.fn() },
    thread: { findUnique: jest.fn(), update: jest.fn() },
    typingStatus: { upsert: jest.fn(), updateMany: jest.fn() },
    messageReaction: { upsert: jest.fn() },
  };
  // The interactive transaction runs its callback against the same mock, so
  // the calls made inside it are visible on the model mocks above.
  // The interactive transaction hands its callback a separate client whose
  // message.create and thread.update forward to the model mocks above and
  // record that they went through it. A write made on the plain client inside
  // the callback is not part of the transaction in Prisma, and is not
  // recorded here either.
  const viaTransaction: Record<string, boolean> = {};
  prismaMock.__viaTransaction = viaTransaction;
  const models = prismaMock as {
    message: { create: (a: unknown) => unknown };
    thread: { update: (a: unknown) => unknown };
  };
  prismaMock.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
    fn({
      message: {
        create: (args: unknown) => {
          viaTransaction.messageCreate = true;
          return models.message.create(args);
        },
      },
      thread: {
        update: (args: unknown) => {
          viaTransaction.threadUpdate = true;
          return models.thread.update(args);
        },
      },
    }),
  );
  return { __esModule: true, default: prismaMock };
});

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../services/mentionLimiter', () => ({
  consumeMention: jest.fn().mockResolvedValue({ allowed: true, current: 0, limit: 100, needsWarning: false }),
}));

jest.mock('../services/inboxService', () => ({
  createMentionInboxItems: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../utils/projectRoomPolicy', () => ({
  getLinkedProjectStatus: jest.fn().mockResolvedValue(null),
  isRoomWriteBlocked: jest.fn().mockReturnValue(false),
}));

jest.mock('../plugins/manager', () => ({
  pluginManager: {
    emit: jest.fn().mockResolvedValue(undefined),
    isPluginActive: jest.fn().mockReturnValue(false),
  },
}));

import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { socketHandler } from '../services/socketService';
import { disconnectUserSockets } from '../lib/sessionToken';
import { consumeMention } from '../services/mentionLimiter';
import { logger } from '../utils/logger';
import { MAX_AI_CONTEXT_SERIALIZED_LENGTH, MAX_RESEARCH_TAG_LENGTH } from '../utils/validation';

// ── helpers ──────────────────────────────────────────────────────────────────

const JWT_SECRET = process.env.JWT_SECRET!; // set in jest.setup.js

function makeValidJwt(userId: string): string {
  return jwt.sign({ userId }, JWT_SECRET);
}

const DB_USER = {
  id: 'user-1',
  username: 'testuser',
  displayName: 'Test User',
  userType: 'HUMAN',
  isActive: true,
  isAdmin: false,
  tokenVersion: 0,
};

/**
 * Build a minimal mock socket.io Server that captures use() and on()
 * callbacks.
 *
 * Both callback array element types are declared as returning
 * `Promise<void>` (not `void`) because socketService's real handlers are
 * async and every call site below does `await authMw(...)` /
 * `await getConnectionHandler()(...)` on the captured callback — these are
 * load-bearing awaits (the handler's DB/redis work must finish before the
 * test asserts). A `void`-typed callback signature made those awaits type-
 * check as "await has no effect on the type of this expression" (TS80007)
 * even though they matter at runtime; typing the return as Promise<void>
 * keeps the awaits meaningful to the type checker too.
 */
function buildMockIo() {
  const useCbs: ((socket: unknown, next: (err?: Error) => void) => Promise<void>)[] = [];
  const connectionCbs: ((socket: unknown) => Promise<void>)[] = [];
  const toEmit = jest.fn();

  const io = {
    use: jest.fn((cb: (socket: unknown, next: (err?: Error) => void) => Promise<void>) => {
      useCbs.push(cb);
    }),
    on: jest.fn((event: string, cb: (socket: unknown) => Promise<void>) => {
      if (event === 'connection') connectionCbs.push(cb);
    }),
    to: jest.fn(() => ({ emit: toEmit })),
    // The disconnect handler reads io.sockets.sockets.values() to check for
    // other live sockets from the same user. An empty Map is enough for
    // tests that only exercise a single socket (remainingSockets stays []).
    sockets: { sockets: new Map() },
  };

  return {
    io,
    getAuthMiddleware: () => useCbs[0],
    getConnectionHandler: () => connectionCbs[0],
    toEmit,
  };
}

/**
 * Build a minimal mock socket with configurable auth token.
 *
 * `eventHandlers` and `_trigger` are typed to return `Promise<void>` (not
 * `void`) for the same reason as buildMockIo() above: every `message:send` /
 * `room:join` / `disconnect` handler registered via socket.on() is async,
 * and `await socket._trigger(...)` at the call sites below is load-bearing —
 * it waits for the handler's DB/redis side effects before the test asserts.
 */
function buildMockSocket(opts: { token?: string; userId?: string } = {}) {
  const eventHandlers: Record<string, (...args: unknown[]) => Promise<void>> = {};
  const socket = {
    handshake: { auth: { token: opts.token } },
    userId: opts.userId,
    // what io.use records for an accepted handshake (the connection handler
    // re-checks it against a fresh user row)
    data: opts.userId ? { session: { userId: opts.userId, claim: undefined as unknown } } : ({} as Record<string, unknown>),
    disconnect: jest.fn(),
    username: undefined as string | undefined,
    userType: undefined as string | undefined,
    join: jest.fn(),
    emit: jest.fn(),
    to: jest.fn(() => ({ emit: jest.fn() })),
    on: jest.fn((event: string, cb: (...args: unknown[]) => Promise<void>) => {
      eventHandlers[event] = cb;
    }),
    _trigger: (event: string, ...args: unknown[]) => eventHandlers[event]?.(...args),
  };
  return socket;
}

const mockRedis = {
  sAdd: jest.fn().mockResolvedValue(1),
  sRem: jest.fn().mockResolvedValue(1),
  setEx: jest.fn().mockResolvedValue('OK'),
};

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(DB_USER);
  (prisma.user.update as jest.Mock).mockResolvedValue(DB_USER);
  (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.message.create as jest.Mock).mockResolvedValue({
    id: 'msg-1',
    content: 'hello',
    roomId: 'room-1',
    senderId: 'user-1',
    messageType: 'TEXT',
    sender: DB_USER,
    reactions: [],
    attachments: [],
  });
  (prisma.room.update as jest.Mock).mockResolvedValue({});
});

// ── io.use auth middleware ─────────────────────────────────────────────────

describe('socketHandler — io.use auth middleware', () => {
  it('accepts a valid JWT and attaches userId/username to the socket', async () => {
    const { io, getAuthMiddleware } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const authMw = getAuthMiddleware();
    const socket = buildMockSocket({ token: makeValidJwt('user-1') });
    const next = jest.fn();

    await authMw(socket, next);

    expect(next).toHaveBeenCalledWith(); // no error arg
    expect(socket.userId).toBe('user-1');
    expect(socket.username).toBe('testuser');
  });

  it('rejects a socket with no token (missing token)', async () => {
    // Mutation target: remove the `if (!token)` guard → next() is called
    // without an error and the socket proceeds without authentication.
    const { io, getAuthMiddleware } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const authMw = getAuthMiddleware();
    const socket = buildMockSocket({ token: undefined });
    const next = jest.fn();

    await authMw(socket, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    const error = next.mock.calls[0][0] as Error;
    expect(error.message).toMatch(/token required/i);
  });

  it('rejects a socket with an invalid JWT (malformed token)', async () => {
    // Mutation target: bypass jwt.verify → invalid token would be accepted.
    const { io, getAuthMiddleware } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const authMw = getAuthMiddleware();
    const socket = buildMockSocket({ token: 'not.a.valid.jwt' });
    const next = jest.fn();

    await authMw(socket, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    const error = next.mock.calls[0][0] as Error;
    expect(error.message).toMatch(/authentication failed/i);
  });

  it('rejects a byoa_ token (JWT-only socket auth — current behavior)', async () => {
    // Socket auth currently only accepts JWTs; byoa_ agent tokens are rejected
    // because they are not valid JWTs. This is intentional current behavior.
    // Do NOT add BYOA support here — it is not in scope.
    const { io, getAuthMiddleware } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const authMw = getAuthMiddleware();
    const socket = buildMockSocket({ token: 'byoa_some_agent_token_here' });
    const next = jest.fn();

    await authMw(socket, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    // byoa_ tokens fail jwt.verify and hit the catch → "Authentication failed"
    expect((next.mock.calls[0][0] as Error).message).toMatch(/authentication failed/i);
  });

  it('rejects when the user is inactive', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...DB_USER, isActive: false });
    const { io, getAuthMiddleware } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const authMw = getAuthMiddleware();
    const socket = buildMockSocket({ token: makeValidJwt('user-1') });
    const next = jest.fn();

    await authMw(socket, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect((next.mock.calls[0][0] as Error).message).toMatch(/inactive/i);
  });

  // Session revocation: the handshake applies the same version rule as
  // `authenticate` (lib/sessionToken.ts). Mutation target: drop the
  // sessionTokenIsCurrent check in io.use -> the stale-token cases connect.
  describe('session token version', () => {
    async function handshake(token: string, userVersion: number) {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...DB_USER, tokenVersion: userVersion });
      const { io, getAuthMiddleware } = buildMockIo();
      socketHandler(io as never, prisma as never, mockRedis);
      const socket = buildMockSocket({ token });
      const next = jest.fn();
      await getAuthMiddleware()(socket, next);
      return { socket, next };
    }
    const withClaim = (v: number) => jwt.sign({ userId: 'user-1', tokenVersion: v }, JWT_SECRET);

    it('accepts a token whose version equals the user version', async () => {
      const { socket, next } = await handshake(withClaim(2), 2);
      expect(next).toHaveBeenCalledWith();
      expect(socket.userId).toBe('user-1');
    });

    it('refuses a token signed before a password change, with the answer of an invalid token', async () => {
      const stale = await handshake(withClaim(0), 1);
      const garbage = await handshake('not.a.valid.jwt', 1);
      expect(stale.next).toHaveBeenCalledWith(expect.any(Error));
      expect((stale.next.mock.calls[0][0] as Error).message).toBe(
        (garbage.next.mock.calls[0][0] as Error).message,
      );
      expect((stale.next.mock.calls[0][0] as Error).message).toMatch(/authentication failed/i);
      expect(stale.socket.userId).toBeUndefined();
    });

    it('puts an accepted socket into its personal room at once, and a refused one nowhere', async () => {
      // A password change closes a user's sockets through the room user:<id>
      // (disconnectUserSockets); a socket that joined only later could escape.
      // Mutation target: drop the join in io.use -> the first expectation fails.
      const ok = await handshake(withClaim(2), 2);
      expect(ok.socket.join).toHaveBeenCalledWith('user:user-1');
      const refused = await handshake(withClaim(0), 2);
      expect(refused.socket.join).not.toHaveBeenCalled();
    });

    it('accepts a token without the claim while the user is at the default version', async () => {
      const { socket, next } = await handshake(makeValidJwt('user-1'), 0);
      expect(next).toHaveBeenCalledWith();
      expect(socket.userId).toBe('user-1');
    });

    it('refuses a token without the claim once the user version was bumped', async () => {
      const { socket, next } = await handshake(makeValidJwt('user-1'), 1);
      expect(next).toHaveBeenCalledWith(expect.any(Error));
      expect(socket.userId).toBeUndefined();
    });
  });
});

// ── connection handler — room joins ───────────────────────────────────────

describe('socketHandler — connection: joins only pre-authorized rooms', () => {
  it('joins only rooms where the user has a participant record', async () => {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([
      { userId: 'user-1', roomId: 'room-1', room: { id: 'room-1', name: 'General' } },
      { userId: 'user-1', roomId: 'room-2', room: { id: 'room-2', name: 'Dev' } },
    ]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';

    await getConnectionHandler()(socket);

    const joinedRooms = (socket.join as jest.Mock).mock.calls.map((c) => c[0]);
    expect(joinedRooms).toContain('room-1');
    expect(joinedRooms).toContain('room-2');
    // Also joins the user-specific room
    expect(joinedRooms).toContain('user:user-1');
  });
});

// ── connection: the session is re-checked against a fresh row ──────────────
//
// The handshake reads the user row before it decides. A password change that
// commits (and closes the user's sockets) between that read and the verdict is
// not seen by the handshake, so the connection handler compares what the
// handshake accepted with the row its lastSeen update returns, before presence,
// rooms or handlers.
// Mutation targets: drop the comparison in the connection handler, or any one
// of its terms (isActive, userId, version), or the socket.data record in
// io.use -> the matching case below stays connected.

describe('socketHandler, connection: session re-check', () => {
  async function connect(opts: { claim?: number; userRow: Record<string, unknown> }) {
    // the handshake sees a row that accepts the token; the connection handler's
    // update then returns the row as it is by then
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...DB_USER, tokenVersion: opts.claim ?? 0 });
    (prisma.user.update as jest.Mock).mockResolvedValue(opts.userRow);
    const { io, getAuthMiddleware, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({
      token: opts.claim === undefined ? makeValidJwt('user-1') : jwt.sign({ userId: 'user-1', tokenVersion: opts.claim }, JWT_SECRET),
    });
    const next = jest.fn();
    await getAuthMiddleware()(socket, next);
    expect(next).toHaveBeenCalledWith();
    await getConnectionHandler()(socket);
    return socket;
  }

  it('drops a socket whose handshake accepted the old version after a password change landed in between', async () => {
    // The handshake's user read is held back; the password change commits and
    // closes the user's sockets (none yet: this one has not joined) while it is
    // pending; then the handshake continues with the OLD row and accepts.
    let releaseRead!: (row: unknown) => void;
    (prisma.user.findUnique as jest.Mock).mockReturnValue(new Promise((resolve) => { releaseRead = resolve; }));
    const { io, getAuthMiddleware, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({ token: jwt.sign({ userId: 'user-1', tokenVersion: 0 }, JWT_SECRET) });
    const next = jest.fn();

    const handshake = getAuthMiddleware()(socket, next);
    const bumpedRow = { ...DB_USER, tokenVersion: 1 };
    (prisma.user.update as jest.Mock).mockResolvedValue(bumpedRow);
    const closed: unknown[] = [];
    disconnectUserSockets({ in: () => ({ disconnectSockets: () => closed.push('called') }) }, 'user-1');
    releaseRead({ ...DB_USER, tokenVersion: 0 });
    await handshake;

    expect(next).toHaveBeenCalledWith(); // the handshake itself cannot see the bump
    await getConnectionHandler()(socket);

    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(prisma.roomParticipant.findMany).not.toHaveBeenCalled();
    expect(mockRedis.sAdd).not.toHaveBeenCalled();
    expect(socket.on).not.toHaveBeenCalled(); // no event handler is registered
  });

  it('keeps a socket whose session still matches the fresh row', async () => {
    const socket = await connect({ claim: 2, userRow: { ...DB_USER, tokenVersion: 2 } });
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(mockRedis.sAdd).toHaveBeenCalledWith('online_users', 'user-1');
    expect(socket.on).toHaveBeenCalled();
  });

  it('keeps a no-claim socket while the fresh row is still at the default version', async () => {
    const socket = await connect({ userRow: { ...DB_USER, tokenVersion: 0 } });
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('drops a no-claim socket once the fresh row was bumped', async () => {
    const socket = await connect({ userRow: { ...DB_USER, tokenVersion: 1 } });
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  it('drops a socket whose user was deactivated after the handshake', async () => {
    const socket = await connect({ claim: 0, userRow: { ...DB_USER, tokenVersion: 0, isActive: false } });
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(prisma.roomParticipant.findMany).not.toHaveBeenCalled();
  });

  it('drops a socket whose recorded user is not the user of the fresh row', async () => {
    const socket = await connect({ claim: 0, userRow: { ...DB_USER, id: 'someone-else', tokenVersion: 0 } });
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  describe('when the fresh read fails', () => {
    // Prisma's update() rejects (P2025) for a user that was deleted, and rejects
    // on a pool or database error; it never returns null. The socket must be
    // dropped before presence, rooms or handlers, with no unhandled rejection.
    // Mutation target: drop the disconnect in the catch -> these cases stay
    // connected.
    async function connectWithFailingRead(error: unknown) {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...DB_USER, tokenVersion: 0 });
      (prisma.user.update as jest.Mock).mockRejectedValue(error);
      const { io, getAuthMiddleware, getConnectionHandler } = buildMockIo();
      socketHandler(io as never, prisma as never, mockRedis);
      const socket = buildMockSocket({ token: jwt.sign({ userId: 'user-1', tokenVersion: 0 }, JWT_SECRET) });
      await getAuthMiddleware()(socket, jest.fn());
      await expect(getConnectionHandler()(socket)).resolves.toBeUndefined();
      return socket;
    }

    it.each([
      ['a P2025-shaped error (user deleted)', Object.assign(new Error('Record to update not found.'), { code: 'P2025' })],
      ['a generic database error', new Error('connection pool timeout')],
    ])('drops the socket on %s', async (_label, error) => {
      const socket = await connectWithFailingRead(error);
      expect(socket.disconnect).toHaveBeenCalledTimes(1);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(mockRedis.sAdd).not.toHaveBeenCalled();
      expect(prisma.roomParticipant.findMany).not.toHaveBeenCalled();
      expect(socket.on).not.toHaveBeenCalled();
    });
  });

  it('drops a socket that carries no recorded session at all (fails closed)', async () => {
    (prisma.user.update as jest.Mock).mockResolvedValue({ ...DB_USER, tokenVersion: 0 });
    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({ userId: 'user-1' });
    socket.data = {} as typeof socket.data;
    socket.username = 'testuser';
    await getConnectionHandler()(socket);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });
});

// ── connection: any setup error drops the socket ──────────────────────────
//
// socket.io does not await the connection callback, so a rejected awaited
// call anywhere in the setup after the session re-check (a user deleted
// mid-handshake makes the roomParticipant.findMany for the room joins
// reject with P2025) used to surface as an unhandled rejection and leave
// the socket connected without its rooms and event handlers. The whole
// setup now runs through one catch: log once with the username and call
// disconnect(true); a socket that already dropped is a no-op for
// socket.io's disconnect, so the repeat call is harmless. The re-check
// branch keeps its own catch and log line and never reaches this one.
// Mutation targets: remove the catch around handleConnection, or the
// socket.disconnect(true) inside it -> the rejecting-findMany test below
// fails (no disconnect, and an unhandled rejection).
describe('socketHandler, connection: any setup error drops the socket', () => {
  function setupConnectedSocket() {
    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    return { io, getConnectionHandler, socket };
  }

  it('a rejecting roomParticipant.findMany disconnects the socket, logs once, and leaves no unhandled rejection', async () => {
    (prisma.roomParticipant.findMany as jest.Mock).mockRejectedValue(
      Object.assign(new Error('An operation on the RoomParticipant table failed because no user was found.'), {
        code: 'P2025',
      }),
    );
    const { getConnectionHandler, socket } = setupConnectedSocket();

    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // socket.io does not await the connection callback: call it in the
      // same shape and require the rejection not to float free.
      void getConnectionHandler()(socket);
      // let the rejection settle through the microtask queue so the
      // process could report it as unhandled before we look
      await new Promise((resolve) => setImmediate(resolve));

      expect(socket.disconnect).toHaveBeenCalledTimes(1);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      // logged once, with the username and the error, no token or session data
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('testuser'),
        expect.objectContaining({ code: 'P2025' }),
      );
      expect(logger.warn).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
      // the setup aborted where it failed: no event handlers were registered
      expect(socket.on).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('an error arriving after the socket already dropped stays harmless', async () => {
    // The client vanished while the room query was in flight; socket.io
    // guards disconnect on its connected state, so the catch calling
    // disconnect(true) on an already-closed socket must not throw and must
    // not leave a rejection behind.
    (prisma.roomParticipant.findMany as jest.Mock).mockRejectedValue(new Error('connection terminated'));
    const { getConnectionHandler, socket } = setupConnectedSocket();
    socket.disconnect.mockImplementation(() => {
      // socket.io: a no-op once the socket is closed
    });

    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await expect(getConnectionHandler()(socket)).resolves.toBeUndefined();
      await new Promise((resolve) => setImmediate(resolve));

      // The handler's catch made exactly one disconnect call on the closed
      // socket, and that no-op neither threw nor left a rejection behind.
      expect(socket.disconnect).toHaveBeenCalledTimes(1);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('the re-check failure path logs once through its own catch and never reaches the outer one', async () => {
    // No double log for the re-check branch: its own catch logs the warn
    // and returns, so the outer catch (logger.error) stays untouched.
    (prisma.user.update as jest.Mock).mockRejectedValue(new Error('connection pool timeout'));
    const { getConnectionHandler, socket } = setupConnectedSocket();

    await getConnectionHandler()(socket);

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('re-check failed'),
      expect.any(Error),
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(prisma.roomParticipant.findMany).not.toHaveBeenCalled();
  });

  it('regression: the normal path still joins the personal and the authorized rooms', async () => {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([
      { userId: 'user-1', roomId: 'room-1', room: { id: 'room-1', name: 'General' } },
      { userId: 'user-1', roomId: 'room-2', room: { id: 'room-2', name: 'Dev' } },
    ]);
    const { getConnectionHandler, socket } = setupConnectedSocket();

    await getConnectionHandler()(socket);

    const joinedRooms = (socket.join as jest.Mock).mock.calls.map((c) => c[0]);
    expect(joinedRooms).toContain('user:user-1');
    expect(joinedRooms).toContain('room-1');
    expect(joinedRooms).toContain('room-2');
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

// ── message:send — membership re-check ───────────────────────────────────

describe('socketHandler — message:send: re-checks membership', () => {
  async function setupConnectedSocket() {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';

    await getConnectionHandler()(socket);
    return socket;
  }

  it('emits an error to the socket when the user is NOT a member of the room', async () => {
    // Mutation target: remove the `!participation` → error-emit guard →
    // the socket emits no error and proceeds to create a message.
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
    const socket = await setupConnectedSocket();

    await socket._trigger('message:send', { content: 'hello', roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/not authorized/i) }),
    );
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });

  it('creates a message when the user IS a member of the room', async () => {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const socket = await setupConnectedSocket();

    await socket._trigger('message:send', { content: 'hello', roomId: 'room-1' });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    expect(socket.emit).not.toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/not authorized/i) }),
    );
  });
});

// ── message:send, thread replies ────────────────────────────────────────

describe('socketHandler, message:send: thread replies', () => {
  async function setupMember() {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    return { socket, toEmit };
  }

  it('stores the reply and bumps messageCount and lastActivity in the same transaction', async () => {
    // Mutation targets: drop the thread.update call; change the increment
    // to 0; move the update out of the transaction callback (the
    // $transaction assertion fails).
    (prisma.thread.findUnique as jest.Mock).mockResolvedValue({ id: 'thread-1', roomId: 'room-1' });
    const viaTransaction = (prisma as unknown as { __viaTransaction: Record<string, boolean> }).__viaTransaction;
    for (const k of Object.keys(viaTransaction)) delete viaTransaction[k];
    (prisma.thread.update as jest.Mock).mockResolvedValue({});
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'reply', roomId: 'room-1', threadId: 'thread-1' });

    expect(prisma.thread.findUnique as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'thread-1' },
      select: { id: true, roomId: true },
    });
    expect(prisma.$transaction as jest.Mock).toHaveBeenCalledTimes(1);
    expect(viaTransaction).toEqual({ messageCreate: true, threadUpdate: true });
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ roomId: 'room-1', threadId: 'thread-1' }) }),
    );
    expect(prisma.thread.update as jest.Mock).toHaveBeenCalledTimes(1);
    expect(prisma.thread.update as jest.Mock).toHaveBeenCalledWith({
      where: { id: 'thread-1' },
      data: { messageCount: { increment: 1 }, lastActivity: expect.any(Date) },
    });
    expect(toEmit).toHaveBeenCalledWith('message:new', expect.anything());
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('refuses an unknown thread and writes nothing', async () => {
    (prisma.thread.findUnique as jest.Mock).mockResolvedValue(null);
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'reply', roomId: 'room-1', threadId: 'thread-nope' });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/threadId must name a thread/i) }),
    );
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.thread.update as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.room.update as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('message:new', expect.anything());
  });

  it('refuses a thread of another room and writes nothing', async () => {
    // Mutation target: drop the `thread.roomId !== data.roomId` comparison.
    (prisma.thread.findUnique as jest.Mock).mockResolvedValue({ id: 'thread-2', roomId: 'room-2' });
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'reply', roomId: 'room-1', threadId: 'thread-2' });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/threadId must name a thread/i) }),
    );
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.thread.update as jest.Mock).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty string', ''],
    ['a blank string', '   '],
    ['a number', 42],
    ['a string with a NUL character', 'thread\u0000x'],
    ['a string with a lone surrogate', 'thread\ud800x'],
  ])('refuses %s as threadId without a lookup', async (_label, threadId) => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'reply', roomId: 'room-1', threadId });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/threadId must name a thread/i) }),
    );
    expect(prisma.thread.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });

  it('a refused threadId consumes no mention quota, even with a billable mention in the content', async () => {
    // Mutation target: move the thread check after the mention-quota block.
    (prisma.thread.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([
      { mentionKey: 'helper', createdById: 'someone-else', quotaExempt: false, agentUser: { username: 'helper-agent' } },
    ]);
    const { socket } = await setupMember();

    await socket._trigger('message:send', {
      content: 'hey @helper please look',
      roomId: 'room-1',
      threadId: 'thread-nope',
    });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/threadId must name a thread/i) }),
    );
    expect(consumeMention as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });

  it('the same mention in a valid thread reply does consume the quota (control)', async () => {
    (prisma.thread.findUnique as jest.Mock).mockResolvedValue({ id: 'thread-1', roomId: 'room-1' });
    (prisma.thread.update as jest.Mock).mockResolvedValue({});
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([
      { mentionKey: 'helper', createdById: 'someone-else', quotaExempt: false, agentUser: { username: 'helper-agent' } },
    ]);
    const { socket } = await setupMember();

    await socket._trigger('message:send', {
      content: 'hey @helper please look',
      roomId: 'room-1',
      threadId: 'thread-1',
    });

    expect(consumeMention as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('checks membership before it looks the thread up', async () => {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);

    await socket._trigger('message:send', { content: 'reply', roomId: 'room-1', threadId: 'thread-1' });

    expect(prisma.thread.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });

  it('a top-level message (no threadId, or null) touches no thread and opens no transaction', async () => {
    // Mutation target: run the thread branch for a missing threadId.
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'top', roomId: 'room-1' });
    await socket._trigger('message:send', { content: 'top', roomId: 'room-1', threadId: null });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(2);
    expect(prisma.thread.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.thread.update as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.$transaction as jest.Mock).not.toHaveBeenCalled();
    for (const call of (prisma.message.create as jest.Mock).mock.calls) {
      expect(call[0].data.threadId).toBeUndefined();
    }
  });
});

// ── message:send, mention quota ────────────────────────────────────────────

// The budget bills a sender iff the message mentions an active room agent by
// the shared mention rule (mentionsHandle), the same one the agent gateway
// uses to dispatch the agent. The table below is byte-identical to the one in
// the gateway's loop-guard test.
const MENTION_RULE_ROWS: [string, string, string, boolean][] = [
  ['bare handle', '@helper', 'helper', true],
  ['upper case', '@HELPER', 'helper', true],
  ['trailing dot', 'ask @helper.', 'helper', true],
  ['trailing comma', '@helper, please', 'helper', true],
  ['in parentheses', '(@helper)', 'helper', true],
  ['comma before the at sign', 'hi,@helper', 'helper', true],
  ['hyphen after the handle', '@helper-x', 'helper', true],
  ['exclamation after the handle', '@helper!', 'helper', true],
  ['dot after a short handle', '@trio.', 'trio', true],
  ['hyphen after a short handle', '@trio-x', 'trio', true],
  ['longer handle with the same start', '@helpers', 'helper', false],
  ['longer word starting with the handle', '@trilogue', 'tri', false],
  ['e-mail address ending in a dot part', 'x@helper.de', 'helper', false],
  ['e-mail address', 'email@helper', 'helper', false],
  ['dot before the at sign', 'first.@helper', 'helper', false],
  ['hyphen before the at sign', 'a-@helper', 'helper', false],
  ['no at sign', 'helper', 'helper', false],
  ['a dot in the handle is literal', '@helperzx', 'helper.x', false],
  ['empty content', '', 'helper', false],
];

describe('socketHandler, message:send: mention quota', () => {
  async function setupMember() {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);
    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    return { socket, toEmit };
  }

  function agentInRoom(mentionKey: string, username = `${mentionKey}-agent`) {
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([
      { mentionKey, createdById: 'someone-else', quotaExempt: false, agentUser: { username } },
    ]);
  }

  // Empty content is refused by the message bound before the quota is read, so
  // that row of the shared table cannot be driven through this entry.
  const DRIVABLE_ROWS = MENTION_RULE_ROWS.filter(([, content]) => content !== '');

  it.each(DRIVABLE_ROWS)('bills by the mention rule, mention key: %s', async (_label, content, key, billed) => {
    agentInRoom(key);
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content, roomId: 'room-1' });

    expect(consumeMention as jest.Mock).toHaveBeenCalledTimes(billed ? 1 : 0);
  });

  it.each(DRIVABLE_ROWS)('bills by the mention rule, username: %s', async (_label, content, handle, billed) => {
    agentInRoom('unrelatedkey', handle);
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content, roomId: 'room-1' });

    expect(consumeMention as jest.Mock).toHaveBeenCalledTimes(billed ? 1 : 0);
  });

  it('an agent with an empty username is not mentioned by a bare at sign', async () => {
    agentInRoom('unrelatedkey', '');
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'meet @ noon', roomId: 'room-1' });

    expect(consumeMention as jest.Mock).not.toHaveBeenCalled();
  });

  // Which mentions are billable: the agent must not be the sender's own and
  // must not be quota-exempt; where both exemptions point the same way the
  // message is billed only when neither applies. Only a HUMAN sender is billed.
  it.each([
    ['another user\'s agent', { createdById: 'someone-else', quotaExempt: false }, 'HUMAN', true],
    ['the sender\'s own agent', { createdById: 'user-1', quotaExempt: false }, 'HUMAN', false],
    ['a quota-exempt agent', { createdById: 'someone-else', quotaExempt: true }, 'HUMAN', false],
    ['the sender\'s own quota-exempt agent', { createdById: 'user-1', quotaExempt: true }, 'HUMAN', false],
    ['another user\'s agent, AI agent sender', { createdById: 'someone-else', quotaExempt: false }, 'AI_AGENT', false],
  ])('bills by the exemptions: %s', async (_label, agent, senderType, billed) => {
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([
      { mentionKey: 'helper', agentUser: { username: 'helper-agent' }, ...agent },
    ]);
    const { socket } = await setupMember();
    socket.userType = senderType;

    await socket._trigger('message:send', { content: 'hey @helper', roomId: 'room-1' });

    expect(consumeMention as jest.Mock).toHaveBeenCalledTimes(billed ? 1 : 0);
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('a mention that reaches the warning threshold warns the sender and the message is still stored', async () => {
    (consumeMention as jest.Mock).mockResolvedValueOnce({
      allowed: true,
      current: 12,
      limit: 15,
      needsWarning: true,
    });
    agentInRoom('helper');
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'hey @helper', roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith(
      'mention:warning',
      expect.objectContaining({ type: 'threshold', current: 12, limit: 15, remaining: 3 }),
    );
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('a spent budget refuses the message: nothing stored, nothing broadcast, the sender is warned', async () => {
    (consumeMention as jest.Mock).mockResolvedValueOnce({
      allowed: false,
      current: 15,
      limit: 15,
      needsWarning: false,
    });
    agentInRoom('helper');
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'hey @helper', roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith(
      'mention:warning',
      expect.objectContaining({ type: 'limit_reached' }),
    );
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('message:new', expect.anything());
  });

  it('a message within budget is stored and broadcast (control)', async () => {
    agentInRoom('helper');
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'hey @helper', roomId: 'room-1' });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    expect(toEmit).toHaveBeenCalledWith('message:new', expect.anything());
  });
});

// ── message:send, characters Postgres cannot store ─────────────────────────

// Postgres refuses a NUL in text and Prisma cannot serialise a lone surrogate,
// so a send whose content carries either is refused on the error channel with
// the reason, before any query, instead of reaching the insert and ending in
// the catch's generic "Failed to send message".
describe('socketHandler, message:send: content Postgres cannot store', () => {
  async function setupMember() {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
    return { socket, toEmit };
  }

  it.each([
    ['a NUL character', 'hello\u0000world'],
    ['a lone surrogate', 'hello\ud800world'],
  ])('refuses content with %s without a query', async (_label, content) => {
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content, roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({
        message: expect.stringMatching(/characters that cannot be stored/i),
      }),
    );
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('message:new', expect.anything());
  });

  it.each([
    ['a NUL character', 'room\u00001'],
    ['a lone surrogate', 'room\ud8001'],
  ])('refuses a roomId with %s without a query', async (_label, roomId) => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'hello', roomId });

    expect(socket.emit).toHaveBeenCalledWith('error', {
      message: 'Room id contains characters that cannot be stored',
    });
    expect(socket.emit).not.toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/^Message contains/) }),
    );
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
  });

  it('stores content with a well-formed emoji (a surrogate pair)', async () => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'shipped \u{1F680} today', roomId: 'room-1' });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });
});

// ── message:send, content length and type bound ──────────────────────────────

// The bound is the message create schema (utils/validation.ts), applied before
// any query: content past 10,000 characters, a non-string, an empty string or a
// run of blanks is refused on the error channel with the schema's own message.
// Mutation target: neutralise the validateMessageContent guard in
// socketService.ts message:send -> the refused cases below reach the create.
describe('socketHandler, message:send: content length and type bound', () => {
  async function setupMember() {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
    return { socket, toEmit };
  }

  it('accepts content at the bound (10000 characters)', async () => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'x'.repeat(10000), roomId: 'room-1' });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('refuses 10001 characters with the schema message, before the membership query', async () => {
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'x'.repeat(10001), roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith('error', {
      message: 'Message cannot exceed 10,000 characters',
    });
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('message:new', expect.anything());
  });

  it.each([
    ['a number', 42, /must be a string/],
    ['null', null, /must be a string/],
    ['an absent content', undefined, /required/],
    ['an empty string', '', /^Message cannot be empty$/],
    ['a whitespace-only string', '   \t\n ', /^Message cannot be empty$/],
  ])('refuses %s without a query', async (_label, content, messagePattern) => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content, roomId: 'room-1' });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(messagePattern) }),
    );
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });
});

// ── message:send, aiContext and researchTag bounds ───────────────────────────

// The two message:send fields the content bound above does not carry are
// bounded by the same central constants (utils/validation.ts): aiContext only
// as an object whose JSON serialisation fits 8,192 characters, researchTag
// only as a string within 100. A refused value answers on the error channel
// before the first query, so no message row is ever built from it; null and
// an absent field stay absent (the columns are nullable).
// Mutation target: neutralise the validateMessageContextFields guard in
// socketService.ts message:send -> every refused row below reaches the
// membership query and the create.
describe('socketHandler, message:send: aiContext and researchTag bounds', () => {
  const AI_BOUND = MAX_AI_CONTEXT_SERIALIZED_LENGTH; // 8192
  const TAG_BOUND = MAX_RESEARCH_TAG_LENGTH; // 100
  // {"k":"..."} carries 8 characters of JSON overhead.
  const aiContextSized = (serializedLength: number) => ({
    k: 'x'.repeat(serializedLength - '{"k":""}'.length),
  });

  async function setupMember() {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
    return { socket, toEmit };
  }

  it.each([
    ['aiContext at the bound (8,192 characters serialised)', { aiContext: aiContextSized(AI_BOUND) }],
    ['researchTag at the bound (100 characters)', { researchTag: 't'.repeat(TAG_BOUND) }],
    ['aiContext null (absent)', { aiContext: null }],
    ['researchTag null (absent)', { researchTag: null }],
  ])('sends with %s', async (_label, fields) => {
    const { socket } = await setupMember();

    await socket._trigger('message:send', { content: 'hello', roomId: 'room-1', ...fields });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    const data = (prisma.message.create as jest.Mock).mock.calls[0][0].data;
    for (const [key, value] of Object.entries(fields)) {
      expect(data[key]).toEqual(value);
    }
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it.each([
    ['aiContext past the bound (8,193 characters serialised)', { aiContext: aiContextSized(AI_BOUND + 1) }, /aiContext cannot exceed 8,192 characters serialised/],
    ['aiContext as a number', { aiContext: 42 }, /aiContext must be an object/],
    ['aiContext as a string', { aiContext: 'ctx' }, /aiContext must be an object/],
    ['aiContext as an array', { aiContext: [1, 2, 3] }, /aiContext must be an object/],
    ['aiContext as a boolean', { aiContext: true }, /aiContext must be an object/],
    ['researchTag past the bound (101 characters)', { researchTag: 't'.repeat(TAG_BOUND + 1) }, /researchTag must be a string of at most 100 characters/],
    ['researchTag as a number', { researchTag: 42 }, /researchTag must be a string of at most 100 characters/],
    ['researchTag as an object', { researchTag: { tag: 'x' } }, /researchTag must be a string of at most 100 characters/],
  ])('refuses %s before the first query', async (_label, fields, messagePattern) => {
    const { socket, toEmit } = await setupMember();

    await socket._trigger('message:send', { content: 'hello', roomId: 'room-1', ...fields });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(messagePattern) }),
    );
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('message:new', expect.anything());
  });

  it('still refuses an over-long researchTag when an at-the-bound aiContext would pass on its own', async () => {
    // Both fields ride the same guard: one refused field must not slip
    // through because the other one is fine.
    const { socket } = await setupMember();

    await socket._trigger('message:send', {
      content: 'hello',
      roomId: 'room-1',
      aiContext: aiContextSized(AI_BOUND),
      researchTag: 't'.repeat(TAG_BOUND + 1),
    });

    expect(socket.emit).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ message: expect.stringMatching(/researchTag/) }),
    );
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
  });
});

// ── room:join — membership check ──────────────────────────────────────────

describe('socketHandler — room:join: membership check', () => {
  async function setupConnectedSocket() {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';

    await getConnectionHandler()(socket);
    return socket;
  }

  it('does NOT join the room when the user is not a participant', async () => {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
    const socket = await setupConnectedSocket();

    // Clear initial join calls from connection setup
    (socket.join as jest.Mock).mockClear();

    await socket._trigger('room:join', { roomId: 'restricted-room' });

    const joinedRooms = (socket.join as jest.Mock).mock.calls.map((c) => c[0]);
    expect(joinedRooms).not.toContain('restricted-room');
  });

  it('joins the room when the user has a participant record', async () => {
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'allowed-room',
    });
    const socket = await setupConnectedSocket();

    (socket.join as jest.Mock).mockClear();

    await socket._trigger('room:join', { roomId: 'allowed-room' });

    expect(socket.join).toHaveBeenCalledWith('allowed-room');
  });
});

// ── typing:start / typing:stop — membership gate ───────────────────────────
//
// TypingStatus.roomId has no foreign key, so an unguarded handler lets any
// client upsert typing rows for arbitrary room ids and broadcast
// typing:update into rooms it is not in, including a victim's `user:`
// personal room. The gate refuses silently (typing is best-effort): no
// write, no broadcast, no error event.
describe('socketHandler — typing:start / typing:stop: membership gate', () => {
  async function setupConnectedSocket() {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';

    await getConnectionHandler()(socket);
    (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
    (socket.to as jest.Mock).mockClear();
    return socket;
  }

  /** The `emit` fn of the n-th socket.to(roomId) call. */
  function emittedTo(socket: ReturnType<typeof buildMockSocket>, n = 0) {
    return (socket.to as jest.Mock).mock.results[n].value.emit as jest.Mock;
  }

  it.each(['typing:start', 'typing:stop'] as const)(
    '%s by a participant upserts the row and broadcasts to the room',
    async (event) => {
      (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
        userId: 'user-1',
        roomId: 'room-1',
      });
      (prisma.typingStatus.upsert as jest.Mock).mockResolvedValue({});
      const socket = await setupConnectedSocket();

      await socket._trigger(event, { roomId: 'room-1' });

      expect(prisma.roomParticipant.findUnique).toHaveBeenCalledWith({
        where: { userId_roomId: { userId: 'user-1', roomId: 'room-1' } },
      });
      expect(prisma.typingStatus.upsert).toHaveBeenCalledTimes(1);
      const upsertArg = (prisma.typingStatus.upsert as jest.Mock).mock.calls[0][0];
      expect(upsertArg.where).toEqual({
        userId_roomId: { userId: 'user-1', roomId: 'room-1' },
      });
      const isTyping = event === 'typing:start';
      expect(upsertArg.create.isTyping).toBe(isTyping);
      expect(upsertArg.update.isTyping).toBe(isTyping);
      expect(socket.to).toHaveBeenCalledWith('room-1');
      expect(emittedTo(socket)).toHaveBeenCalledWith('typing:update', {
        username: 'testuser',
        userType: 'HUMAN',
        isTyping,
      });
    },
  );

  it.each(['typing:start', 'typing:stop'] as const)(
    '%s by a NON-participant writes and broadcasts nothing',
    async (event) => {
      (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
      const socket = await setupConnectedSocket();

      await socket._trigger(event, { roomId: 'room-1' });

      expect(prisma.typingStatus.upsert as jest.Mock).not.toHaveBeenCalled();
      expect(socket.to).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalled(); // best-effort: no error event
    },
  );

  it.each(['typing:start', 'typing:stop'] as const)(
    '%s with a `user:` room id is refused before any query, even with a participant row',
    async (event) => {
      // The membership query is mocked to HIT here: the refusal must come
      // from the `user:` shape check, not from a missing row.
      (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
        userId: 'user-1',
        roomId: 'user:victim-2',
      });
      const socket = await setupConnectedSocket();

      await socket._trigger(event, { roomId: 'user:victim-2' });

      expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
      expect(prisma.typingStatus.upsert as jest.Mock).not.toHaveBeenCalled();
      expect(socket.to).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a missing roomId', {}],
    ['an empty roomId', { roomId: '' }],
    ['a non-string roomId', { roomId: 42 }],
  ])('%s is refused before any query', async (_label, data) => {
    for (const event of ['typing:start', 'typing:stop'] as const) {
      (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
        userId: 'user-1',
        roomId: 'room-1',
      });
      const socket = await setupConnectedSocket();

      await socket._trigger(event, data);

      expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
      expect(prisma.typingStatus.upsert as jest.Mock).not.toHaveBeenCalled();
      expect(socket.to).not.toHaveBeenCalled();
    }
  });
});

// ── reaction:add — message room membership + emoji bound ───────────────────
//
// Without the gate any client could upsert a reaction onto any message by id
// and broadcast reaction:added into that message's room. The message row is
// now loaded first; unknown message or non-participant writes nothing and
// answers with the file's generic error shape (message:send emits "error" to
// non-participants too), one indistinct message for every refused case.
describe('socketHandler — reaction:add: message room membership + emoji bound', () => {
  const VALID_EMOJI = '\u{1F44D}'; // 👍, 2 UTF-16 code units
  const REACTION_FAILURE = { message: 'Failed to add reaction' };

  async function setupMember() {
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    (prisma.roomParticipant.findUnique as jest.Mock).mockClear();
    return { socket, toEmit, io };
  }

  it('upserts and broadcasts to the message room for a participant with a valid emoji', async () => {
    (prisma.message.findUnique as jest.Mock).mockResolvedValue({ roomId: 'room-1' });
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    (prisma.messageReaction.upsert as jest.Mock).mockResolvedValue({ id: 'reaction-1' });
    const { socket, toEmit, io } = await setupMember();

    await socket._trigger('reaction:add', { messageId: 'msg-1', emoji: VALID_EMOJI });

    expect(prisma.message.findUnique).toHaveBeenCalledWith({
      where: { id: 'msg-1' },
      select: { roomId: true },
    });
    expect(prisma.roomParticipant.findUnique).toHaveBeenCalledWith({
      where: { userId_roomId: { userId: 'user-1', roomId: 'room-1' } },
    });
    expect(prisma.messageReaction.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.messageReaction.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          messageId_userId_emoji: { messageId: 'msg-1', userId: 'user-1', emoji: VALID_EMOJI },
        },
      }),
    );
    expect(toEmit).toHaveBeenCalledWith('reaction:added', {
      messageId: 'msg-1',
      emoji: VALID_EMOJI,
      userId: 'user-1',
      reaction: { id: 'reaction-1' },
    });
    // The broadcast goes to the message's own room, nowhere else.
    expect(io.to).toHaveBeenCalledWith('room-1');
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('still accepts an emoji of exactly the 16-code-unit bound', async () => {
    (prisma.message.findUnique as jest.Mock).mockResolvedValue({ roomId: 'room-1' });
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    (prisma.messageReaction.upsert as jest.Mock).mockResolvedValue({ id: 'reaction-1' });
    const { socket } = await setupMember();

    await socket._trigger('reaction:add', { messageId: 'msg-1', emoji: VALID_EMOJI.repeat(8) });

    expect(prisma.messageReaction.upsert as jest.Mock).toHaveBeenCalledTimes(1);
    expect(socket.emit).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('writes and broadcasts nothing for a NON-participant of the message room', async () => {
    // Mutation target: make isRoomParticipant always return true → the
    // upsert and the broadcast below would run.
    (prisma.message.findUnique as jest.Mock).mockResolvedValue({ roomId: 'room-9' });
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
    const { socket, toEmit } = await setupMember();

    await socket._trigger('reaction:add', { messageId: 'msg-1', emoji: VALID_EMOJI });

    expect(prisma.messageReaction.upsert as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('reaction:added', expect.anything());
    expect(socket.emit).toHaveBeenCalledWith('error', REACTION_FAILURE);
  });

  it('writes and broadcasts nothing for an unknown messageId', async () => {
    // Mutation target: drop the message lookup / run the upsert first →
    // the upsert would run before anything is known about the message.
    (prisma.message.findUnique as jest.Mock).mockResolvedValue(null);
    const { socket, toEmit } = await setupMember();

    await socket._trigger('reaction:add', { messageId: 'msg-nope', emoji: VALID_EMOJI });

    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.messageReaction.upsert as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('reaction:added', expect.anything());
    expect(socket.emit).toHaveBeenCalledWith('error', REACTION_FAILURE);
  });

  it.each([
    ['an empty string', ''],
    ['17 code units (one past the bound)', VALID_EMOJI.repeat(8) + 'x'],
    ['a 40-character string', 'a'.repeat(40)],
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['an object', { emoji: VALID_EMOJI }],
  ])('writes and broadcasts nothing for %s as emoji', async (_label, emoji) => {
    (prisma.message.findUnique as jest.Mock).mockResolvedValue({ roomId: 'room-1' });
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });
    const { socket, toEmit } = await setupMember();

    await socket._trigger('reaction:add', { messageId: 'msg-1', emoji });

    expect(prisma.messageReaction.upsert as jest.Mock).not.toHaveBeenCalled();
    expect(toEmit).not.toHaveBeenCalledWith('reaction:added', expect.anything());
    expect(socket.emit).toHaveBeenCalledWith('error', REACTION_FAILURE);
  });
});

// ── redis offline-queue call-site audit (agent-tasks 60efd603) ─────────────
//
// index.ts's shared redis client sets `disableOfflineQueue: true` (see
// index-redis-offline-queue.test.ts for the client-option decision itself),
// so a Redis outage makes sAdd/sRem reject immediately instead of queuing.
// These tests pin that socketService's two presence call sites handle that
// rejection without it becoming an unhandled rejection, aborting unrelated
// cleanup, or producing an incorrect user-facing error. The message:<id> cache
// write (setEx) is gone: a message send touches no Redis key, which the
// message:send case below guards.
describe('socketHandler — redis command rejection is handled at every call site', () => {
  it('connection: an sAdd rejection does not abort the rest of connection setup', async () => {
    // Mutation target: remove the try/catch around the sAdd call in
    // socketService.ts → this rejection propagates out of the async
    // connection handler and prisma.user.update (last-seen) below it is
    // never reached.
    (mockRedis.sAdd as jest.Mock).mockRejectedValueOnce(new Error('client offline'));
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';

    await expect(getConnectionHandler()(socket)).resolves.not.toThrow();

    expect(mockRedis.sAdd).toHaveBeenCalledWith('online_users', 'user-1');
    // The rest of connection setup still ran despite the redis failure.
    expect(prisma.user.update as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'user-1' } }),
    );
  });

  it('message:send: stores and broadcasts the message and writes it to no Redis key', async () => {
    // The message:<id> SETEX cache was removed: nothing read it and it grew the
    // Redis keyspace without bound. A send must still store (Prisma) and
    // broadcast (message:new) and writes nothing to Redis on the way: presence
    // (sAdd on connect, sRem on disconnect) is the only use of this client.
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
      userId: 'user-1',
      roomId: 'room-1',
    });

    const { io, getConnectionHandler, toEmit } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);
    // The connect itself wrote presence; only what the send adds counts.
    Object.values(mockRedis).forEach((fn) => (fn as jest.Mock).mockClear());

    await socket._trigger('message:send', { content: 'hello', roomId: 'room-1' });

    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    expect(toEmit).toHaveBeenCalledWith('message:new', expect.anything());
    // No Redis command of any kind: the check covers sAdd and sRem too, which
    // a re-introduced message copy could use.
    Object.values(mockRedis).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });

  it('disconnect: an sRem rejection does not abort the rest of disconnect cleanup', async () => {
    // Mutation target: remove the try/catch around the sRem call in
    // socketService.ts → this rejection propagates out of the async
    // disconnect handler and prisma.user.update (last-seen) below it, plus
    // the typingStatus cleanup, is never reached.
    (mockRedis.sRem as jest.Mock).mockRejectedValueOnce(new Error('client offline'));
    (prisma.roomParticipant.findMany as jest.Mock).mockResolvedValue([]);

    const { io, getConnectionHandler } = buildMockIo();
    socketHandler(io as never, prisma as never, mockRedis);

    const socket = buildMockSocket({ token: makeValidJwt('user-1'), userId: 'user-1' });
    socket.userId = 'user-1';
    socket.username = 'testuser';
    socket.userType = 'HUMAN';
    await getConnectionHandler()(socket);

    (prisma.user.update as jest.Mock).mockClear();

    await expect(socket._trigger('disconnect')).resolves.not.toThrow();

    expect(mockRedis.sRem).toHaveBeenCalledWith('online_users', 'user-1');
    expect(prisma.user.update as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'user-1' } }),
    );
  });
});
