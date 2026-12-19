/**
 * Unit tests for server/src/services/tokenManager.ts (AES-256-GCM).
 *
 * Guards tested:
 *   1. storeToken encrypts and getTokenForUser decrypts to the original value (round-trip).
 *   2. A tampered GCM auth tag causes getTokenForUser to throw.
 *   3. Calling storeToken with INTEGRATION_ENCRYPTION_KEY absent throws.
 *   4. getTokenForUser returns null for a revoked or missing token record.
 *   5. getTokenForUser returns null for an expired token with no refreshToken,
 *      and the token is marked as error (markError is called).
 *   6. tryRefresh marks the token as error when the outbound refresh call fails.
 *   7. The Microsoft refresh goes to the authority named by the row's tenantId column
 *      ('common' when the column is empty or the 'default' placeholder).
 *   8. markError merges the error fields into the metadata the row already has.
 *   9. resolveToken reads only the user's own row; there is no tenant-wide fallback.
 *
 * Crypto stays REAL (no mocking of node:crypto). prisma and logger are mocked.
 *
 * Mutation-test intent:
 *   - Removing the `if (!key) throw` guard in getIntegrationKey() breaks test 3.
 *   - `decipher.setAuthTag(authTag)` is pinned by the round-trip test (test 1):
 *     without it GCM final() throws even on a valid tag, so a correct token fails
 *     to decrypt. The tamper test (test 2) additionally proves a flipped tag is
 *     rejected while the original tag is accepted (genuine tamper-detection).
 *   - Removing the `token.status !== 'active'` check in getTokenForUser() breaks test 4.
 *   - Removing the `markError` call in tryRefresh() breaks tests 5 and 6.
 *   - Reading the tenant from `metadata` again instead of the `tenantId` column breaks test 7.
 *   - Re-adding a tenant-wide fallback to resolveToken() breaks test 9.
 *   - Replacing the merged metadata in markError() with only the error fields breaks test 8.
 */

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    integrationToken: {
      upsert: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

jest.mock('../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import prisma from '../lib/prisma';
import { storeToken, getTokenForUser, resolveToken } from '../services/tokenManager';

// ── helpers ──────────────────────────────────────────────────────────────────

/** Build a future Date (default 1 h from now) for expiresAt. */
function futureDate(offsetMs = 3_600_000): Date {
  return new Date(Date.now() + offsetMs);
}

/** Build a past Date (default 1 s ago) for an expired token. */
function pastDate(offsetMs = 1_000): Date {
  return new Date(Date.now() - offsetMs);
}

/**
 * Call storeToken (with a null, i.e. tenant-wide, userId) and capture the
 * encrypted values written to prisma. A null userId routes storeToken
 * through the findFirst + create/update transaction path (upsert's compound
 * unique where clause rejects a null userId), so this captures the `create`
 * call, not `upsert`. Returns the encrypted accessToken and refreshToken as
 * stored.
 */
async function captureEncryptedTokens(
  accessToken: string,
  refreshToken?: string,
): Promise<{ accessToken: string; refreshToken: string | null }> {
  let captured: { accessToken: string; refreshToken: string | null } | null = null;

  (prisma.integrationToken.create as jest.Mock).mockImplementationOnce(
    async ({ data }: { data: { accessToken: string; refreshToken: string | null } }) => {
      captured = { accessToken: data.accessToken, refreshToken: data.refreshToken };
      return {};
    },
  );

  await storeToken(
    '_cap_provider',
    '_cap_scope',
    { accessToken, refreshToken, expiresIn: 3600 },
    'system',
    null,
  );

  if (!captured) throw new Error('storeToken did not call prisma.integrationToken.create');
  return captured;
}

// ── test suite ───────────────────────────────────────────────────────────────

describe('tokenManager — AES-256-GCM', () => {
  const TEST_INTEGRATION_KEY = 'test-gcm-integration-key-for-tests';

  beforeEach(() => {
    process.env.INTEGRATION_ENCRYPTION_KEY = TEST_INTEGRATION_KEY;
    process.env.MICROSOFT_CLIENT_ID = 'ms-client-id';
    process.env.MICROSOFT_CLIENT_SECRET = 'ms-client-secret';
    jest.clearAllMocks();
    (prisma.integrationToken.update as jest.Mock).mockResolvedValue({});
    (prisma.integrationToken.upsert as jest.Mock).mockResolvedValue({});
    (prisma.integrationToken.create as jest.Mock).mockResolvedValue({});
    (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (fn: (tx: typeof prisma) => Promise<void>) => fn(prisma),
    );
  });

  afterEach(() => {
    delete process.env.INTEGRATION_ENCRYPTION_KEY;
    delete process.env.MICROSOFT_CLIENT_ID;
    delete process.env.MICROSOFT_CLIENT_SECRET;
  });

  // ── 1. Encrypt / decrypt round-trip ────────────────────────────────────

  describe('encrypt/decrypt round-trip', () => {
    it('getTokenForUser returns the original accessToken stored by storeToken', async () => {
      const { accessToken: encAccess } = await captureEncryptedTokens('xoxb-real-slack-token');

      // The stored value is encrypted, not the plaintext.
      expect(encAccess).not.toBe('xoxb-real-slack-token');
      // It must contain two colons (iv:authTag:cipher).
      expect(encAccess.split(':').length).toBe(3);

      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-1',
        provider: '_cap_provider',
        scope: '_cap_scope',
        userId: null,
        accessToken: encAccess,
        refreshToken: null,
        expiresAt: futureDate(),
        metadata: {},
        status: 'active',
      });

      const result = await getTokenForUser('_cap_provider', '_cap_scope', 'user-1');
      expect(result).toBe('xoxb-real-slack-token');
    });

    // Built once with node:crypto alone: SHA-256 of the test key, IV 00..0b.
    const SAMPLE_IV = '000102030405060708090a0b';
    const SAMPLE_TAG = 'ace1dc431d250fb59b8d2e3e0b2d4e23';
    const SAMPLE_CIPHER = 'aa065100cf8c5e73d5347da921526bf52ad68e276ff49cc8';

    function mockStoredAccessToken(stored: string): void {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-fixed',
        provider: '_cap_provider',
        scope: '_cap_scope',
        userId: 'user-1',
        accessToken: stored,
        refreshToken: null,
        expiresAt: futureDate(),
        metadata: {},
        status: 'active',
      });
    }

    it('reads a token stored in the iv:tag:ciphertext form (fixed sample)', async () => {
      mockStoredAccessToken([SAMPLE_IV, SAMPLE_TAG, SAMPLE_CIPHER].join(':'));

      const result = await getTokenForUser('_cap_provider', '_cap_scope', 'user-1');
      expect(result).toBe('stored-before-the-change');
    });

    it.each([
      ['its tag cut to 4 bytes', [SAMPLE_IV, SAMPLE_TAG.slice(0, 8), SAMPLE_CIPHER].join(':')],
      ['a fourth part', [SAMPLE_IV, SAMPLE_TAG, SAMPLE_CIPHER, 'aabb'].join(':')],
    ])('refuses the fixed sample with %s', async (_label, stored) => {
      mockStoredAccessToken(stored);

      await expect(getTokenForUser('_cap_provider', '_cap_scope', 'user-1')).rejects.toThrow();
    });

    it('each storeToken call produces a unique ciphertext (random IV)', async () => {
      const calls: string[] = [];
      (prisma.integrationToken.create as jest.Mock).mockImplementation(
        async ({ data }: { data: { accessToken: string } }) => {
          calls.push(data.accessToken);
          return {};
        },
      );
      await storeToken('p', 's', { accessToken: 'same', expiresIn: 3600 }, 'u', null);
      await storeToken('p', 's', { accessToken: 'same', expiresIn: 3600 }, 'u', null);
      expect(calls[0]).not.toBe(calls[1]);
    });
  });

  // ── 2. Tampered GCM auth tag throws ───────────────────────────────────

  describe('tampered auth tag', () => {
    it('getTokenForUser throws when the stored accessToken has a flipped GCM auth tag', async () => {
      const { accessToken: encAccess } = await captureEncryptedTokens('sensitive-secret');

      // Format: iv_hex:authTag_hex:cipher_hex
      const parts = encAccess.split(':');
      expect(parts).toHaveLength(3);
      const [ivHex, authTagHex, cipherHex] = parts;

      // Flip every bit of the auth tag to guarantee a mismatch.
      const authTagBuf = Buffer.from(authTagHex, 'hex');
      const flipped = Buffer.alloc(authTagBuf.length);
      for (let i = 0; i < authTagBuf.length; i++) {
        flipped[i] = authTagBuf[i] ^ 0xff;
      }
      const tampered = `${ivHex}:${flipped.toString('hex')}:${cipherHex}`;

      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-tampered',
        provider: '_cap_provider',
        scope: '_cap_scope',
        userId: null,
        accessToken: tampered,
        refreshToken: null,
        expiresAt: futureDate(),
        metadata: {},
        status: 'active',
      });

      await expect(getTokenForUser('_cap_provider', '_cap_scope', 'user-1')).rejects.toThrow();

      // Control: the SAME ciphertext with the ORIGINAL (correct) auth tag decrypts
      // fine, so the rejection above is specifically the tag mismatch, not a generic
      // decrypt failure (genuine tamper-detection, not "any change throws").
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-original',
        provider: '_cap_provider',
        scope: '_cap_scope',
        userId: null,
        accessToken: encAccess,
        refreshToken: null,
        expiresAt: futureDate(),
        metadata: {},
        status: 'active',
      });
      await expect(getTokenForUser('_cap_provider', '_cap_scope', 'user-1')).resolves.toBe('sensitive-secret');
    });
  });

  // ── 3. Missing INTEGRATION_ENCRYPTION_KEY ─────────────────────────────

  describe('missing INTEGRATION_ENCRYPTION_KEY', () => {
    it('storeToken throws when INTEGRATION_ENCRYPTION_KEY is absent', async () => {
      delete process.env.INTEGRATION_ENCRYPTION_KEY;
      await expect(
        storeToken('p', 's', { accessToken: 'tok', expiresIn: 3600 }, 'user'),
      ).rejects.toThrow('INTEGRATION_ENCRYPTION_KEY not configured');
    });
  });

  // ── 4. getTokenForUser returns null for revoked / missing records ──────────────

  describe('getTokenForUser - null cases', () => {
    it('returns null when the token record has status "revoked"', async () => {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-rev',
        provider: 'p', scope: 's', userId: null,
        accessToken: 'encrypted', refreshToken: null,
        expiresAt: futureDate(), metadata: {}, status: 'revoked',
      });
      expect(await getTokenForUser('p', 's', 'user-1')).toBeNull();
    });

    it('returns null when the token record has status "error"', async () => {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-err',
        provider: 'p', scope: 's', userId: null,
        accessToken: 'encrypted', refreshToken: null,
        expiresAt: futureDate(), metadata: {}, status: 'error',
      });
      expect(await getTokenForUser('p', 's', 'user-1')).toBeNull();
    });

    it('returns null when prisma returns null (no matching record)', async () => {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce(null);
      expect(await getTokenForUser('p', 's', 'user-1')).toBeNull();
    });
  });

  // ── 5. Expired token with no refreshToken → markError called ──────────

  describe('getTokenForUser - expired token without refreshToken', () => {
    it('returns null and marks the token as error when refreshToken is absent', async () => {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-exp',
        provider: 'p', scope: 's', userId: null,
        accessToken: 'some-encrypted-access',
        refreshToken: null,
        expiresAt: pastDate(),
        metadata: {}, status: 'active',
      });

      const result = await getTokenForUser('p', 's', 'user-1');

      expect(result).toBeNull();
      // markError must have persisted status:'error' to the DB.
      expect(prisma.integrationToken.update as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tok-exp' },
          data: expect.objectContaining({ status: 'error' }),
        }),
      );
    });
  });

  // ── 6. tryRefresh marks error when outbound refresh call fails ─────────

  describe('tryRefresh — refresh call failure', () => {
    it('marks the token as error and returns null when the Microsoft refresh endpoint fails', async () => {
      // Generate encrypted access+refresh tokens via storeToken.
      const { accessToken: encAccess, refreshToken: encRefresh } =
        await captureEncryptedTokens('old-access', 'my-refresh-token');
      expect(encRefresh).not.toBeNull();

      // Mock fetch to return a non-ok response → Microsoft handler throws.
      const mockFetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_grant' }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global as any).fetch = mockFetch;

      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-ms-exp',
        provider: 'microsoft',
        scope: 'mail',
        userId: null,
        accessToken: encAccess,
        refreshToken: encRefresh,
        expiresAt: pastDate(),
        metadata: { tenantId: 'common' },
        status: 'active',
      });

      const result = await getTokenForUser('microsoft', 'mail', 'user-1');

      expect(result).toBeNull();
      expect(prisma.integrationToken.update as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tok-ms-exp' },
          data: expect.objectContaining({ status: 'error' }),
        }),
      );

      // Clean up the global fetch mock.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (global as any).fetch;
    });

    it('returns null (no error) for an unknown provider that has no refresh handler', async () => {
      const { accessToken: encAccess, refreshToken: encRefresh } =
        await captureEncryptedTokens('acc', 'ref');

      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce({
        id: 'tok-unknown',
        provider: 'unknown-provider',
        scope: 'api',
        userId: null,
        accessToken: encAccess,
        refreshToken: encRefresh,
        expiresAt: pastDate(),
        metadata: {},
        status: 'active',
      });

      const result = await getTokenForUser('unknown-provider', 'api', 'user-1');
      // No handler → tryRefresh logs a warning and returns null → getTokenForUser returns null.
      expect(result).toBeNull();
      // markError is NOT called for an unknown provider (no handler path doesn't call it).
      expect(prisma.integrationToken.update as jest.Mock).not.toHaveBeenCalled();
    });
  });

  // ── 9. resolveToken reads only the user's own token ───────────────────

  describe('resolveToken', () => {
    it('returns null without a userId and never looks up a tenant-wide row', async () => {
      expect(await resolveToken('p', 's', null)).toBeNull();
      expect(await resolveToken('p', 's', undefined)).toBeNull();
      expect(prisma.integrationToken.findFirst as jest.Mock).not.toHaveBeenCalled();
    });

    it('returns null for a user without a token instead of falling back to a tenant-wide row', async () => {
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValue(null);
      expect(await resolveToken('p', 's', 'user-1')).toBeNull();
      expect(prisma.integrationToken.findFirst as jest.Mock).toHaveBeenCalledTimes(1);
      expect(prisma.integrationToken.findFirst as jest.Mock).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ userId: 'user-1' }) }),
      );
    });
  });

  // ── 7/8. Microsoft refresh tenant and metadata kept on error ──────────

  describe('Microsoft refresh', () => {
    async function expiredMicrosoftRow(overrides: Record<string, unknown>) {
      const { accessToken, refreshToken } = await captureEncryptedTokens('old-access', 'my-refresh-token');
      return {
        id: 'tok-ms',
        provider: 'microsoft',
        scope: 'graph',
        userId: 'user-1',
        tenantId: null,
        accessToken,
        refreshToken,
        expiresAt: pastDate(),
        metadata: {},
        status: 'active',
        ...overrides,
      };
    }

    function mockRefreshFetch(ok: boolean) {
      const mockFetch = jest.fn().mockResolvedValue({
        ok,
        status: ok ? 200 : 400,
        json: async () => ({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global as any).fetch = mockFetch;
      return mockFetch;
    }

    afterEach(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (global as any).fetch;
    });

    it('refreshes against the tenant stored in the tenantId column, ignoring metadata', async () => {
      const row = await expiredMicrosoftRow({
        tenantId: 'contoso-tenant-id',
        metadata: { tenantId: 'wrong-from-metadata' },
      });
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce(row);
      (prisma.integrationToken.update as jest.Mock).mockResolvedValueOnce({ ...row });
      const mockFetch = mockRefreshFetch(true);

      await getTokenForUser('microsoft', 'graph', 'user-1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe(
        'https://login.microsoftonline.com/contoso-tenant-id/oauth2/v2.0/token',
      );
    });

    it.each([[null], ['default'], ['']])(
      'falls back to the common authority when the tenantId column is %p',
      async (tenantId) => {
        const row = await expiredMicrosoftRow({ tenantId });
        (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce(row);
        (prisma.integrationToken.update as jest.Mock).mockResolvedValueOnce({ ...row });
        const mockFetch = mockRefreshFetch(true);

        await getTokenForUser('microsoft', 'graph', 'user-1');

        expect(mockFetch.mock.calls[0][0]).toBe(
          'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        );
      },
    );

    it('keeps the existing metadata and adds the error fields when the refresh fails', async () => {
      const row = await expiredMicrosoftRow({
        tenantId: 'contoso-tenant-id',
        metadata: { siteName: 'kept', nested: { a: 1 } },
      });
      (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce(row);
      mockRefreshFetch(false);

      const result = await getTokenForUser('microsoft', 'graph', 'user-1');

      expect(result).toBeNull();
      expect(prisma.integrationToken.update as jest.Mock).toHaveBeenCalledWith({
        where: { id: 'tok-ms' },
        data: {
          status: 'error',
          metadata: {
            siteName: 'kept',
            nested: { a: 1 },
            error: 'Microsoft refresh failed: 400',
            errorAt: expect.any(String),
          },
        },
      });
    });

    it.each([[null], [['not', 'an', 'object']], ['text']])(
      'writes only the error fields when the row metadata is %p',
      async (metadata) => {
        const row = await expiredMicrosoftRow({ metadata, refreshToken: null });
        (prisma.integrationToken.findFirst as jest.Mock).mockResolvedValueOnce(row);

        await getTokenForUser('microsoft', 'graph', 'user-1');

        expect(prisma.integrationToken.update as jest.Mock).toHaveBeenCalledWith({
          where: { id: 'tok-ms' },
          data: {
            status: 'error',
            metadata: { error: 'No refresh token available', errorAt: expect.any(String) },
          },
        });
      },
    );
  });
});
