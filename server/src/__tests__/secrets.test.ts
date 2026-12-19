/**
 * Security tests for src/routes/secrets.ts — CRIT gap coverage
 *
 * Guards tested:
 *   1. Per-user ownership: GET /:id, PUT /:id, DELETE /:id each return 403
 *      when the requesting user is not the secret owner.
 *   2. Encrypt-on-write: POST and PUT with a new value must store an
 *      encrypted value (different from the plaintext input), for user secrets
 *      (/api/secrets, owner id as salt) and for project secrets
 *      (/api/projects/:id/secrets, project id as salt).
 *
 * Mutation-check intent:
 *   - Drop `if (secret.userId !== userId) return 403` from GET/PUT/DELETE →
 *     the non-owner test for that verb fails.
 *   - Remove the `encryptSecret(value, userId)` call in POST/PUT and store
 *     plaintext directly → the encrypt-on-write test fails.
 *   - Remove the `encryptSecret(value, req.params.id)` call in the project-secret
 *     POST or PUT and store plaintext directly → the matching project test fails.
 */

// Module-level variable injected into the mocked authenticate middleware.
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
    userSecret: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    project: {
      findUnique: jest.fn(),
    },
    projectSecret: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

// routes/projects.ts imports these at load time; the secret routes use none of them.
jest.mock('../services/inboxService', () => ({
  createInboxItems: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/resultRouterService', () => ({
  onTaskStatusChanged: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/taskPushService', () => ({
  emitTaskAssignedIfAgent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../plugins/manager', () => ({
  pluginManager: {
    emit: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn(),
    isPluginActive: jest.fn().mockReturnValue(false),
  },
}));

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import express from 'express';
import request from './helpers/loopbackRequest';
import prisma from '../lib/prisma';
import secretsRouter from '../routes/secrets';
import { projectRoutes } from '../routes/projects';
import { decryptSecret } from '../utils/encryption';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/secrets', secretsRouter);
  app.use('/api/projects', projectRoutes);
  return app;
}

// Fixture secrets
const OWNER_SECRET = {
  id: 'secret-1',
  userId: 'user-1',
  name: 'My Secret',
  encryptedValue: 'iv:cipher',
  description: 'test',
  projectId: null,
  project: null,
  lastUsedAt: null,
  lastUsedBy: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const OTHER_USER_SECRET = {
  ...OWNER_SECRET,
  id: 'secret-2',
  userId: 'user-2',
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
});

// ── GET /:id ─────────────────────────────────────────────────────────────────

describe('GET /api/secrets/:id — ownership guard', () => {
  it('returns 200 and the secret when the requesting user is the owner', async () => {
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    const app = buildApp();

    const res = await request(app).get('/api/secrets/secret-1');

    expect(res.status).toBe(200);
    expect(res.body.id).toBe('secret-1');
    // Encrypted value must never be exposed
    expect(res.body.encryptedValue).toBeUndefined();
  });

  it('returns 403 when the requesting user is NOT the owner (ownership guard)', async () => {
    // Mutation target: if the `if (secret.userId !== userId) return 403` guard
    // is removed, this test will fail with a 200 instead of 403.
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OTHER_USER_SECRET);
    const app = buildApp();

    const res = await request(app).get('/api/secrets/secret-2');

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your secret/i);
  });

  it('returns 404 when the secret does not exist', async () => {
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(null);
    const app = buildApp();

    const res = await request(app).get('/api/secrets/nonexistent');

    expect(res.status).toBe(404);
  });
});

// ── PUT /:id ─────────────────────────────────────────────────────────────────

describe('PUT /api/secrets/:id — ownership guard + encrypt-on-write', () => {
  it('returns 200 when the requesting user is the owner', async () => {
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    const updated = { ...OWNER_SECRET, name: 'Updated Name', encryptedValue: 'new:cipher' };
    (prisma.userSecret.update as jest.Mock).mockResolvedValue(updated);
    const app = buildApp();

    const res = await request(app)
      .put('/api/secrets/secret-1')
      .send({ name: 'Updated Name' });

    expect(res.status).toBe(200);
  });

  it('returns 403 when the requesting user is NOT the owner (ownership guard)', async () => {
    // Mutation target: remove the ownership check → non-owner test fails with 200.
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OTHER_USER_SECRET);
    const app = buildApp();

    const res = await request(app)
      .put('/api/secrets/secret-2')
      .send({ name: 'Hijack' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your secret/i);
  });

  it('stores an encrypted value (not plaintext) when a new value is submitted (encrypt-on-write)', async () => {
    // Mutation target: if encryptSecret is bypassed and plaintext is stored,
    // the captured encryptedValue will equal the plaintext input and this test fails.
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    let capturedEncryptedValue: string | undefined;
    (prisma.userSecret.update as jest.Mock).mockImplementation(
      async ({ data }: { data: { encryptedValue?: string } }) => {
        capturedEncryptedValue = data.encryptedValue;
        return { ...OWNER_SECRET, ...data };
      },
    );
    const app = buildApp();
    const plaintext = 'my-super-secret-value';

    const res = await request(app)
      .put('/api/secrets/secret-1')
      .send({ value: plaintext });

    expect(res.status).toBe(200);
    expect(capturedEncryptedValue).toBeDefined();
    expect(capturedEncryptedValue).not.toBe(plaintext);
    // Versioned AES-GCM form, readable with the owner id as salt.
    expect(capturedEncryptedValue).toMatch(/^v2:/);
    expect(decryptSecret(capturedEncryptedValue as string, 'user-1')).toBe(plaintext);
  });
});

// ── DELETE /:id ───────────────────────────────────────────────────────────────

describe('DELETE /api/secrets/:id — ownership guard', () => {
  it('returns 200 when the requesting user is the owner', async () => {
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    (prisma.userSecret.delete as jest.Mock).mockResolvedValue(OWNER_SECRET);
    const app = buildApp();

    const res = await request(app).delete('/api/secrets/secret-1');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 403 when the requesting user is NOT the owner (ownership guard)', async () => {
    // Mutation target: remove the ownership check → non-owner can delete any secret.
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OTHER_USER_SECRET);
    const app = buildApp();

    const res = await request(app).delete('/api/secrets/secret-2');

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your secret/i);
    // The delete must NOT have been called
    expect(prisma.userSecret.delete as jest.Mock).not.toHaveBeenCalled();
  });
});

// ── POST / — encrypt-on-write ─────────────────────────────────────────────────

describe('POST /api/secrets — encrypt-on-write', () => {
  it('stores an encrypted value (not plaintext) on create', async () => {
    // Mutation target: if encryptSecret is bypassed in POST, capturedEncryptedValue
    // will equal the plaintext value and this assertion fails.
    let capturedEncryptedValue: string | undefined;
    (prisma.userSecret.create as jest.Mock).mockImplementation(
      async ({ data }: { data: { encryptedValue?: string } }) => {
        capturedEncryptedValue = data.encryptedValue;
        return {
          id: 'new-secret',
          userId: 'user-1',
          name: 'New Secret',
          encryptedValue: data.encryptedValue,
          description: null,
          projectId: null,
          lastUsedAt: null,
          lastUsedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      },
    );
    const app = buildApp();
    const plaintext = 'plaintext-secret-välue 🔐';

    const res = await request(app)
      .post('/api/secrets')
      .send({ name: 'New Secret', value: plaintext });

    expect(res.status).toBe(200);
    expect(capturedEncryptedValue).toBeDefined();
    expect(capturedEncryptedValue).not.toBe(plaintext);
    expect(capturedEncryptedValue).toMatch(/^v2:/);
    expect(decryptSecret(capturedEncryptedValue as string, 'user-1')).toBe(plaintext);
  });

  it('returns 400 when name or value is missing', async () => {
    const app = buildApp();

    const noValue = await request(app)
      .post('/api/secrets')
      .send({ name: 'My Secret' });
    expect(noValue.status).toBe(400);

    const noName = await request(app)
      .post('/api/secrets')
      .send({ value: 'secretvalue' });
    expect(noName.status).toBe(400);
  });
});

// ── POST/PUT /api/secrets — project-ownership guard (Follow-up to PR #168) ──
//
// When a `projectId` is supplied, both POST and PUT independently verify
// the requesting user owns that project before linking the secret to it:
//   if (!project || project.ownerId !== userId) return 403 'Not your project';
//
// Mutation-check intent:
//   - Drop the POST guard (e.g. `if (false)`) → the "foreign project on
//     create" test below would get 200 instead of 403, and the secret
//     would be created linked to a project the user does not own.

const FOREIGN_PROJECT = { id: 'project-2', ownerId: 'user-2', name: 'Not Mine' };
const OWNED_PROJECT = { id: 'project-1', ownerId: 'user-1', name: 'Mine' };

describe('POST /api/secrets — project-ownership guard', () => {
  it('returns 403 when projectId belongs to a project the user does not own', async () => {
    // Mutation target: removing/weakening this guard lets a user link a new
    // secret to a project they do not own.
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(FOREIGN_PROJECT);
    const app = buildApp();

    const res = await request(app)
      .post('/api/secrets')
      .send({ name: 'New Secret', value: 'v', projectId: 'project-2' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your project/i);
    expect(prisma.userSecret.create as jest.Mock).not.toHaveBeenCalled();
  });

  it('returns 403 when projectId does not reference an existing project', async () => {
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(null);
    const app = buildApp();

    const res = await request(app)
      .post('/api/secrets')
      .send({ name: 'New Secret', value: 'v', projectId: 'nonexistent-project' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your project/i);
  });

  it('allows creation when projectId belongs to a project the user owns', async () => {
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(OWNED_PROJECT);
    (prisma.userSecret.create as jest.Mock).mockResolvedValue({
      id: 'new-secret',
      userId: 'user-1',
      name: 'New Secret',
      encryptedValue: 'iv:cipher',
      description: null,
      projectId: 'project-1',
      lastUsedAt: null,
      lastUsedBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const app = buildApp();

    const res = await request(app)
      .post('/api/secrets')
      .send({ name: 'New Secret', value: 'v', projectId: 'project-1' });

    expect(res.status).toBe(200);
  });
});

describe('PUT /api/secrets/:id — project-ownership guard', () => {
  it('returns 403 when re-linking to a projectId the user does not own', async () => {
    // Mutation target: removing/weakening this guard lets a user re-link an
    // existing secret to a project they do not own.
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(FOREIGN_PROJECT);
    const app = buildApp();

    const res = await request(app)
      .put('/api/secrets/secret-1')
      .send({ projectId: 'project-2' });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not your project/i);
    expect(prisma.userSecret.update as jest.Mock).not.toHaveBeenCalled();
  });

  it('allows re-linking to a projectId the user owns', async () => {
    (prisma.userSecret.findUnique as jest.Mock).mockResolvedValue(OWNER_SECRET);
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(OWNED_PROJECT);
    (prisma.userSecret.update as jest.Mock).mockResolvedValue({
      ...OWNER_SECRET,
      projectId: 'project-1',
    });
    const app = buildApp();

    const res = await request(app)
      .put('/api/secrets/secret-1')
      .send({ projectId: 'project-1' });

    expect(res.status).toBe(200);
  });
});

// ── Project secrets — encrypt-on-write with the project id as salt ───────────

describe('project secrets — encrypt-on-write (POST and PUT /api/projects/:id/secrets)', () => {
  const PROJECT_SECRET_PROJECT = { id: 'project-9', ownerId: 'user-1', teamMemberIds: [] };
  const EXISTING = {
    id: 'psecret-1',
    projectId: 'project-9',
    name: 'Deploy key',
    encryptedValue: 'iv:cipher',
    createdBy: 'user-1',
    permissions: {},
    lastUsedAt: null,
    lastUsedBy: null,
    createdAt: new Date(),
  };
  const PLAINTEXT = 'project-secret-välue 🔐';

  it('POST stores the v2 form that decrypts with the project id as salt', async () => {
    // Mutation target: storing the plaintext (or salting with another id) in the
    // create route makes this fail.
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(PROJECT_SECRET_PROJECT);
    let stored: string | undefined;
    (prisma.projectSecret.create as jest.Mock).mockImplementation(
      async ({ data }: { data: { encryptedValue?: string } }) => {
        stored = data.encryptedValue;
        return { ...EXISTING, encryptedValue: data.encryptedValue };
      },
    );

    const res = await request(buildApp())
      .post('/api/projects/project-9/secrets')
      .send({ name: 'Deploy key', value: PLAINTEXT });

    expect(res.status).toBe(200);
    expect(res.body.encryptedValue).toBeUndefined();
    expect(stored).toBeDefined();
    expect(stored).not.toBe(PLAINTEXT);
    expect(stored).toMatch(/^v2:/);
    expect(decryptSecret(stored as string, 'project-9')).toBe(PLAINTEXT);
    expect(() => decryptSecret(stored as string, 'user-1')).toThrow();
  });

  it('PUT stores the v2 form that decrypts with the project id as salt', async () => {
    // Mutation target: storing the plaintext (or salting with another id) in the
    // update route makes this fail.
    (prisma.project.findUnique as jest.Mock).mockResolvedValue(PROJECT_SECRET_PROJECT);
    (prisma.projectSecret.findUnique as jest.Mock).mockResolvedValue(EXISTING);
    let stored: string | undefined;
    (prisma.projectSecret.update as jest.Mock).mockImplementation(
      async ({ data }: { data: { encryptedValue?: string } }) => {
        stored = data.encryptedValue;
        return { ...EXISTING, ...data };
      },
    );

    const res = await request(buildApp())
      .put('/api/projects/project-9/secrets/psecret-1')
      .send({ value: PLAINTEXT });

    expect(res.status).toBe(200);
    expect(res.body.encryptedValue).toBeUndefined();
    expect(stored).toBeDefined();
    expect(stored).not.toBe(PLAINTEXT);
    expect(stored).toMatch(/^v2:/);
    expect(decryptSecret(stored as string, 'project-9')).toBe(PLAINTEXT);
    expect(() => decryptSecret(stored as string, 'user-1')).toThrow();
  });
});
