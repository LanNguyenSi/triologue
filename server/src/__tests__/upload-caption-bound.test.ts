/**
 * Caption bound tests for src/routes/upload.ts.
 *
 * The optional `caption` form field becomes Message.content, so it is
 * measured against the shared message bound (messageSchemas.create in
 * ../utils/validation.ts) after multer accepted the file and before the
 * participation query:
 *
 *   - a string of at most 10,000 characters is stored as given
 *   - a longer string answers 400 with the schema's own message and the
 *     uploaded file is unlinked
 *   - a non-string (a repeated `caption` field arrives as an array, bracket
 *     notation as an object) answers 400 {"error":"caption must be a string"}
 *     and the file is unlinked
 *   - absent, empty and blank captions keep the base behaviour: the stored
 *     content falls back to "" or keeps the blanks as given
 *
 * The caption is also message content a mention can hide in, so the same file
 * pins the daily mention quota of the upload path (the shared helper
 * services/mentionQuota.ts driven through the route): a caption over the limit
 * answers 429 {error, current, limit}, the file is unlinked and nothing is
 * stored; a warning-threshold hit shows as `mentionWarning` in the response.
 *
 * Mutation-check intent: removing the length check turns the 10,001 test
 * green-through (a message is created); removing the unlink on a refusal
 * turns its unlink assertion red; removing the non-string check turns the
 * array case red (the schema's type message, not the route's own text).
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

jest.mock('../services/mentionLimiter', () => ({
  consumeMention: jest.fn(),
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
import { uploadRoutes } from '../routes/upload';
import { consumeMention } from '../services/mentionLimiter';

// Accepted uploads land in the real server/uploads directory; remove the file
// each mocked create reveals was written, as upload.test.ts does.
const UPLOAD_DIR = path.resolve(__dirname, '../../uploads');

function removeCreatedUploads() {
  const calls = (prisma.message.create as jest.Mock).mock?.calls ?? [];
  for (const [arg] of calls) {
    const url = arg?.data?.attachments?.create?.url;
    if (typeof url === 'string' && url.startsWith('/uploads/')) {
      fs.rmSync(path.join(UPLOAD_DIR, path.basename(url)), { force: true });
    }
  }
}

afterEach(() => {
  removeCreatedUploads();
});

function buildApp() {
  const app = express();
  app.use('/upload', uploadRoutes);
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

// Literal bounds on purpose: importing the route's constant would let a
// changed bound shift the test's own inputs and hide the change.
const BOUND = 10000;
const BOUND_MESSAGE = 'Message cannot exceed 10,000 characters';

beforeEach(() => {
  currentUser = {
    id: 'user-1',
    username: 'user1',
    userType: 'HUMAN',
    displayName: 'User 1',
    isAdmin: false,
  };
  jest.clearAllMocks();
  (prisma.roomParticipant.findUnique as jest.Mock).mockResolvedValue({
    userId: 'user-1',
    roomId: 'room-1',
  });
  (prisma.message.create as jest.Mock).mockResolvedValue(CREATED_MESSAGE);
  (prisma.room.update as jest.Mock).mockResolvedValue({});
  (prisma.agentToken.findMany as jest.Mock).mockResolvedValue([]);
  (consumeMention as jest.Mock).mockResolvedValue({ allowed: true, current: 1, limit: 15, needsWarning: false });
});

const postWithCaption = (app: express.Express, ...captionFields: Array<[string, string]>) => {
  let req = request(app)
    .post('/upload')
    .attach('file', Buffer.from('PNG content'), {
      filename: 'photo.png',
      contentType: 'image/png',
    })
    .field('roomId', 'room-1');
  for (const [name, value] of captionFields) {
    req = req.field(name, value);
  }
  return req;
};

describe('POST /upload: caption content bound', () => {
  it('accepts a caption of exactly 10,000 characters and stores it whole', async () => {
    const res = await postWithCaption(buildApp(), ['caption', 'a'.repeat(BOUND)]);

    expect(res.status).toBe(200);
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
    const content = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(typeof content).toBe('string');
    expect(content).toHaveLength(BOUND);
  });

  it('refuses a caption of 10,001 characters with the schema message and unlinks the file', async () => {
    // Mutation target: remove the length check → a message is created and
    // this assertion (and the "not called" ones below) go red.
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');
    const app = buildApp();

    const res = await postWithCaption(app, ['caption', 'a'.repeat(BOUND + 1)]);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: BOUND_MESSAGE });
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.room.update as jest.Mock).not.toHaveBeenCalled();
    unlinkSpy.mockRestore();
  });

  it('refuses a repeated caption field (an array) with 400 and unlinks the file', async () => {
    // Mutation target: remove the non-string check → the array reaches the
    // schema check and answers with the schema's type message instead of the
    // route's own text, or with the base behaviour a Prisma 500.
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');
    const app = buildApp();

    const res = await postWithCaption(app, ['caption', 'first'], ['caption', 'second']);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'caption must be a string' });
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
    expect(prisma.roomParticipant.findUnique as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.room.update as jest.Mock).not.toHaveBeenCalled();
    unlinkSpy.mockRestore();
  });

  it('refuses a bracket-notation caption (an object) with 400 and unlinks the file', async () => {
    // `caption[a]` parses into the object { a: "nested" } (`caption[0]` would
    // parse into an array, which the repeated-field case above already
    // covers, so this case pins the object arm of the non-string check).
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');
    const app = buildApp();

    const res = await postWithCaption(app, ['caption[a]', 'nested']);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'caption must be a string' });
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    unlinkSpy.mockRestore();
  });

  it('stores an empty caption as the empty string, as at the base', async () => {
    const res = await postWithCaption(buildApp(), ['caption', '']);

    expect(res.status).toBe(200);
    const content = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(content).toBe('');
  });

  it('stores a blank caption as given, as at the base', async () => {
    const res = await postWithCaption(buildApp(), ['caption', '   ']);

    expect(res.status).toBe(200);
    const content = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(content).toBe('   ');
  });

  it('stores an absent caption as the empty string, as at the base', async () => {
    const res = await postWithCaption(buildApp());

    expect(res.status).toBe(200);
    const content = (prisma.message.create as jest.Mock).mock.calls[0][0].data.content;
    expect(content).toBe('');
  });
});

describe('POST /upload: daily mention quota on the caption', () => {
  const HELPER = [{ mentionKey: 'helper', createdById: 'someone-else', quotaExempt: false, agentUser: { username: 'helper-agent' } }];

  beforeEach(() => {
    (prisma.agentToken.findMany as jest.Mock).mockResolvedValue(HELPER);
  });

  it('answers 429 over the limit, unlinks the file and stores no message', async () => {
    (consumeMention as jest.Mock).mockResolvedValueOnce({ allowed: false, current: 15, limit: 15, needsWarning: false });
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync');

    const res = await postWithCaption(buildApp(), ['caption', 'look @helper']);

    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      error: 'Daily mention limit reached (15/15). Resets at midnight UTC.',
      current: 15,
      limit: 15,
    });
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(unlinkSpy).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
    expect(prisma.message.create as jest.Mock).not.toHaveBeenCalled();
    expect(prisma.room.update as jest.Mock).not.toHaveBeenCalled();
    unlinkSpy.mockRestore();
  });

  it('stores the message and answers with mentionWarning at the warning threshold', async () => {
    (consumeMention as jest.Mock).mockResolvedValueOnce({ allowed: true, current: 12, limit: 15, needsWarning: true });

    const res = await postWithCaption(buildApp(), ['caption', 'look @helper']);

    expect(res.status).toBe(200);
    expect(res.body.mentionWarning).toEqual({ current: 12, limit: 15, remaining: 3 });
    expect(prisma.message.create as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('a caption without a billable mention costs no credit and carries no warning field', async () => {
    const res = await postWithCaption(buildApp(), ['caption', 'just a photo']);

    expect(res.status).toBe(200);
    expect(res.body.mentionWarning).toBeUndefined();
    expect(consumeMention as jest.Mock).not.toHaveBeenCalled();
  });

  it('a non-HUMAN sender is not charged for a mention in the caption', async () => {
    currentUser = { ...currentUser, userType: 'AI_AGENT' };

    const res = await postWithCaption(buildApp(), ['caption', 'look @helper']);

    expect(res.status).toBe(200);
    expect(consumeMention as jest.Mock).not.toHaveBeenCalled();
  });
});
