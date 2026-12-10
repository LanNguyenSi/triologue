/**
 * Security tests for src/routes/upload.ts — HIGH gap coverage
 *
 * Guards tested:
 *   1. Shared upload MIME allowlist: disallowed types (e.g. SVG) are rejected with 400.
 *   2. MAX_FILE_SIZE (10 MB): files exceeding the limit are rejected with 413.
 *   3. Room membership ACL: non-members receive 403 (file is cleaned up).
 *   4. Allowed type (image/png) is accepted and results in a successful message.
 *
 * Mutation-check intent:
 *   - Add 'image/svg+xml' to the shared allowlist → the SVG-rejected test fails
 *     (the route would accept it and proceed to the DB layer).
 *   - Remove `if (!participation) return 403` → the non-member test fails.
 */

let currentUser = {
  id: 'user-1',
  username: 'user1',
  userType: 'HUMAN',
  displayName: 'User 1',
  isAdmin: false,
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    (req as { user: unknown }).user = currentUser;
    next();
  },
}));

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    roomParticipant: { findUnique: jest.fn() },
    message: { create: jest.fn() },
    room: { update: jest.fn() },
    project: { findFirst: jest.fn() },
    agentToken: { findMany: jest.fn() },
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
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
    initialize: jest.fn(),
    isPluginActive: jest.fn().mockReturnValue(false),
  },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma';
import { logger } from '../utils/logger';
import { uploadRoutes, MAX_FILE_SIZE } from '../routes/upload';

// The route writes accepted uploads to the real server/uploads directory
// (see UPLOAD_DIR in ../routes/upload.ts). Successful-upload tests below
// leave a file behind there; remove it after each test so repeated runs
// don't accumulate disk artifacts (including the 10 MB exact-size buffer).
const UPLOAD_DIR = path.resolve(__dirname, '../../uploads');

function removeCreatedUploads() {
  const calls = (prisma.message.create as jest.Mock).mock?.calls ?? [];
  for (const [arg] of calls) {
    const url = arg?.data?.attachments?.create?.url;
    if (typeof url === 'string' && url.startsWith('/uploads/')) {
      const filePath = path.join(UPLOAD_DIR, path.basename(url));
      fs.rmSync(filePath, { force: true });
    }
  }
}

afterEach(() => {
  removeCreatedUploads();
});

// multer 2.3.0 decodes WHATWG-escaped sequences (%0A, %0D, %22, ...) in
// `originalname`, so an uploader can smuggle raw control characters into a
// name that previously arrived percent-encoded.
//
// EXPECTED_MAX_FILE_SIZE is the pinned 10 MB the two boundary tests build
// their buffers against; a `describe` below separately asserts the route's
// exported MAX_FILE_SIZE still equals it. Building the buffers from the
// imported constant instead would make the boundary tests self-referential:
// a change to MAX_FILE_SIZE (e.g. an off-by-one) shifts both the route's
// real limit and the test's buffer size together, so the test could never
// fail regardless of what the constant's value became.
const EXPECTED_MAX_FILE_SIZE = 10 * 1024 * 1024;

function buildApp() {
  const app = express();
  // express.json() is not needed for multipart; multer parses it.
  app.use('/upload', uploadRoutes);
  // Set io to null so the socket emit branch is skipped.
  app.set('io', null);
  return app;
}

const CREATED_MESSAGE = {
  id: 'msg-1',
  content: '',
  senderId: 'user-1',
  roomId: 'room-1',
  messageType: 'IMAGE',
  attachments: [
    {
      id: 'att-1',
      filename: 'test.png',
      url: '/uploads/test-uuid.png',
      mimeType: 'image/png',
      size: 100,
      type: 'IMAGE',
    },
  ],
  reactions: [],
  sender: {
    id: 'user-1',
    username: 'user1',
    displayName: 'User 1',
    userType: 'HUMAN',
    avatar: null,
  },
};

beforeEach(() => {
  currentUser = {
    id: 'user-1',
    username: 'user1',
    userType: 'HUMAN',
    displayName: 'User 1',
    isAdmin: false,
  };
  jest.clearAllMocks();
  (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
    userId: 'user-1',
    roomId: 'room-1',
  });
  (prisma.message.create as jest.Mock).mockResolvedValue(CREATED_MESSAGE);
  (prisma.room.update as jest.Mock).mockResolvedValue({});
});

// ── 1. SVG rejected (shared MIME allowlist guard) ─────────────────────────

describe('POST /upload — MIME-type guard', () => {
  it('rejects image/svg+xml (SVG — XSS risk, intentionally excluded) with 400', async () => {
    // Mutation target: if 'image/svg+xml' is added to the shared allowlist, multer
    // passes the file and the route proceeds to the DB layer (returning something
    // other than 400), failing this assertion.
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('<svg><script>alert(1)</script></svg>'), {
        filename: 'malicious.svg',
        contentType: 'image/svg+xml',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not allowed/i);
  });

  it('accepts image/png with 200', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(200);
    expect(res.body.message).toBeDefined();
  });

  it('accepts application/pdf with 200', async () => {
    (prisma.message.create as jest.Mock).mockResolvedValue({
      ...CREATED_MESSAGE,
      messageType: 'FILE',
      attachments: [{ ...CREATED_MESSAGE.attachments[0], type: 'DOCUMENT', mimeType: 'application/pdf' }],
    });
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('%PDF-1.4 content'), {
        filename: 'doc.pdf',
        contentType: 'application/pdf',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(200);
  });

  it('rejects application/octet-stream (binary) with 400', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('\x00\x01\x02binary'), {
        filename: 'binary.bin',
        contentType: 'application/octet-stream',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(400);
  });
});

// ── 1b. originalname control-character sanitization ───────────────────────
//
// multer 2.3.0 decodes %0A/%0D/%22 in the multipart filename field into raw
// CR/LF/". Both the logged name and the persisted attachment filename must
// have those control characters stripped.
//
// Mutation target: make stripControlChars a no-op (return its input
// unchanged) → this test fails because the logged/persisted names still
// carry \n and \r.

describe('POST /upload - originalname control-character sanitization', () => {
  it('strips control characters from the logged and persisted filename', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'evil%0Aname%22.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(200);

    const createCall = (prisma.message.create as jest.Mock).mock.calls[0][0];
    const persistedFilename = createCall.data.attachments.create.filename;
    // eslint-disable-next-line no-control-regex
    expect(persistedFilename).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(persistedFilename).toContain('"'); // not a control char, kept as-is

    const loggedMessage = (logger.info as jest.Mock).mock.calls
      .map((call) => String(call[0]))
      .find((msg) => msg.startsWith('File uploaded:'));
    expect(loggedMessage).toBeDefined();
    // eslint-disable-next-line no-control-regex
    expect(loggedMessage as string).not.toMatch(/[\x00-\x1f\x7f]/);
  });
});

// ── 2. File size guard ────────────────────────────────────────────────────

describe('POST /upload — file size guard', () => {
  it('exports MAX_FILE_SIZE matching the documented 10 MB limit', () => {
    // Mutation target: a change to the route's MAX_FILE_SIZE constant
    // (e.g. an off-by-one) is invisible to the two boundary tests below,
    // since they build their buffers from EXPECTED_MAX_FILE_SIZE rather
    // than from the (possibly-mutated) import; this assertion is what
    // actually pins the constant's value.
    expect(MAX_FILE_SIZE).toBe(EXPECTED_MAX_FILE_SIZE);
  });

  it('rejects files exceeding 10 MB with 413', async () => {
    const app = buildApp();
    // One byte over the 10 MB limit.
    const oversizedBuffer = Buffer.alloc(EXPECTED_MAX_FILE_SIZE + 1, 'x');

    const res = await request(app)
      .post('/upload')
      .attach('file', oversizedBuffer, {
        filename: 'huge.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
  }, 30000); // allow extra time for the large buffer

  it('accepts a body of exactly MAX_FILE_SIZE bytes with 200', async () => {
    // multer 2.3.0 moved this boundary: a file of exactly limits.fileSize
    // bytes is now accepted where 2.2.0 rejected it.
    const app = buildApp();
    const exactSizeBuffer = Buffer.alloc(EXPECTED_MAX_FILE_SIZE, 'x');

    const res = await request(app)
      .post('/upload')
      .attach('file', exactSizeBuffer, {
        filename: 'exact.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(200);
  }, 30000); // allow extra time for the large buffer
});

// ── 3. Room-membership ACL ────────────────────────────────────────────────

describe('POST /upload — room membership ACL', () => {
  it('returns 403 when the user is not a member of the room', async () => {
    // Mutation target: remove `if (!participation) return 403` → non-members
    // can upload files to arbitrary rooms.
    (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue(null);
    // Spy (not mockImplementation) so the real delete still runs — this
    // avoids leaking the temp file to disk while still letting us assert
    // the route actually cleaned up the upload on the 403 path.
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not a member/i);
    // Message must not have been created
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    // Mutation target: removing the `fs.unlinkSync(file.path)` cleanup call
    // on this 403 path would leave the uploaded temp file orphaned on disk.
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
    unlinkSpy.mockRestore();
  });
});

// ── 3b. Linked-project-closed write block (Follow-up to PR #168) ──────────
//
// isRoomWriteBlocked(getLinkedProjectStatus(...)) gates uploads to rooms
// whose linked project has been closed — the uploaded file must be cleaned
// up (fs.unlinkSync) and no message/attachment created.
//
// Mutation-check intent:
//   - Remove `if (isRoomWriteBlocked(linkedProjectStatus)) { ...403... }` →
//     this test would get 200 and prisma.message.create would be called.

describe('POST /upload — linked-project-closed write block', () => {
  afterEach(() => {
    // clearAllMocks() (beforeEach, module-wide) clears calls but not a
    // dynamically-set mockReturnValue — restore the module's declared
    // default explicitly so later describe blocks in this file are not
    // coupled to this block's execution order.
    const { isRoomWriteBlocked } = jest.requireMock('../utils/projectRoomPolicy') as {
      isRoomWriteBlocked: jest.Mock;
    };
    isRoomWriteBlocked.mockReturnValue(false);
  });

  it('returns 403 and does not create a message when the linked project is closed', async () => {
    const { isRoomWriteBlocked } = jest.requireMock('../utils/projectRoomPolicy') as {
      isRoomWriteBlocked: jest.Mock;
    };
    isRoomWriteBlocked.mockReturnValue(true);
    // Spy (not mockImplementation) so the real delete still runs — this
    // avoids leaking the temp file to disk while still letting us assert
    // the route actually cleaned up the upload on the 403 path.
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/linked project is closed/i);
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    // Mutation target: removing the `fs.unlinkSync(file.path)` cleanup call
    // on this 403 path would leave the uploaded temp file orphaned on disk.
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
    unlinkSpy.mockRestore();
  });

  it('allows the upload (200) when the linked project is not closed', async () => {
    const { isRoomWriteBlocked } = jest.requireMock('../utils/projectRoomPolicy') as {
      isRoomWriteBlocked: jest.Mock;
    };
    isRoomWriteBlocked.mockReturnValue(false);
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .field('roomId', 'room-1');

    expect(res.status).toBe(200);
  });
});

// ── 4. Missing file or roomId ─────────────────────────────────────────────

describe('POST /upload — required fields', () => {
  it('returns 400 when no file is attached', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .field('roomId', 'room-1');

    expect(res.status).toBe(400);
  });

  it('returns 400 when roomId is missing', async () => {
    const app = buildApp();

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('PNG content'), {
        filename: 'photo.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(400);
  });
});
