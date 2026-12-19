/**
 * Unit tests for server/src/utils/encryption.ts (AES-256-GCM, versioned
 * `v2:iv:tag:ciphertext`; rows in the old AES-256-CBC `iv:cipher` form stay readable).
 *
 * Guards tested:
 *   1. encrypt → decrypt round-trip returns the original plaintext, in the versioned form.
 *   2. A changed IV, tag or ciphertext byte, a shortened tag, another salt or another
 *      ENCRYPTION_KEY makes decryption throw; it never returns a value.
 *   3. A value written by the old CBC code still decrypts.
 *   4. A current-form value rewritten into the old two-part form neither decrypts to its
 *      plaintext nor lets someone who knows that plaintext choose the result.
 *   5. A string that is neither exactly the current form nor exactly two hex parts throws
 *      "Invalid encrypted format".
 *   6. Calling encryptSecret/decryptSecret with ENCRYPTION_KEY absent throws.
 *
 * No DB, no network, no prisma — pure crypto unit tests using real node:crypto.
 *
 * Mutation-test intent:
 *   - Removing the `if (!key) throw` guard in getEncryptionKey() would break group 6.
 *   - Using the old CBC key for the GCM path breaks group 4 (the forged value then
 *     decrypts to the attacker's chosen text).
 *   - Dropping the strict hex check or the version-marker check breaks group 5.
 *   - Skipping the GCM tag check (or the tag-length check) breaks group 2.
 */

import { encryptSecret, decryptSecret } from '../utils/encryption';

describe('encryption utils — AES-256-GCM (v2) with legacy CBC read', () => {
  const SAVED_KEY = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    // jest.setup.js sets ENCRYPTION_KEY; be explicit so tests are self-contained.
    process.env.ENCRYPTION_KEY = 'test-encryption-key-000000000000';
  });

  afterEach(() => {
    // Restore whatever was set before so other test suites are unaffected.
    if (SAVED_KEY !== undefined) {
      process.env.ENCRYPTION_KEY = SAVED_KEY;
    } else {
      delete process.env.ENCRYPTION_KEY;
    }
  });

  // ── 1. Encrypt → decrypt round-trip ──────────────────────────────────────

  describe('encrypt-then-decrypt round-trip', () => {
    it('returns the original plaintext for a typical secret', () => {
      const plaintext = 'super-secret-api-key-value';
      const salt = 'user-123';
      const encrypted = encryptSecret(plaintext, salt);
      expect(decryptSecret(encrypted, salt)).toBe(plaintext);
    });

    it('round-trips an empty string', () => {
      const encrypted = encryptSecret('', 'any-salt');
      expect(decryptSecret(encrypted, 'any-salt')).toBe('');
    });

    it('round-trips unicode content', () => {
      const plaintext = 'こんにちは 🔐 secret';
      const encrypted = encryptSecret(plaintext, 'unicode-salt');
      expect(decryptSecret(encrypted, 'unicode-salt')).toBe(plaintext);
    });

    it('produces distinct ciphertexts across calls (random IV)', () => {
      const c1 = encryptSecret('same-value', 'same-salt');
      const c2 = encryptSecret('same-value', 'same-salt');
      expect(c1).not.toBe(c2);
    });

    it('writes the versioned form v2:iv:tag:ciphertext with a 12-byte IV and a 16-byte tag', () => {
      const parts = encryptSecret('value', 'salt').split(':');
      expect(parts).toHaveLength(4);
      expect(parts[0]).toBe('v2');
      expect(parts[1]).toMatch(/^[0-9a-f]{24}$/);
      expect(parts[2]).toMatch(/^[0-9a-f]{32}$/);
      expect(parts[3]).toMatch(/^[0-9a-f]{10}$/);
    });
  });

  // ── 2. Anything that is not the original value throws ────────────────────

  describe('tampered or mismatched input', () => {
    const PLAINTEXT = 'original-plaintext-longer-than-a-block';
    const SALT = 'my-salt';

    function split(encrypted: string): { iv: string; tag: string; cipher: string } {
      const [, iv, tag, cipher] = encrypted.split(':');
      return { iv, tag, cipher };
    }
    function flipByte(hex: string, byteIndex: number): string {
      const buf = Buffer.from(hex, 'hex');
      buf[byteIndex] ^= 0x01;
      return buf.toString('hex');
    }

    it.each(['iv', 'tag', 'cipher'] as const)(
      'throws when any single byte of the %s is changed',
      (field) => {
        const parts = split(encryptSecret(PLAINTEXT, SALT));
        const length = parts[field].length / 2;
        expect(length).toBeGreaterThan(0);
        for (let i = 0; i < length; i++) {
          const changed = { ...parts, [field]: flipByte(parts[field], i) };
          expect(() =>
            decryptSecret(`v2:${changed.iv}:${changed.tag}:${changed.cipher}`, SALT),
          ).toThrow();
        }
      },
    );

    it.each([
      ['one byte short', 15],
      ['half length', 8],
      ['one byte', 1],
    ])('throws when the tag is shortened (%s)', (_label, tagBytes) => {
      const { iv, tag, cipher } = split(encryptSecret(PLAINTEXT, SALT));
      const shortTag = tag.slice(0, tagBytes * 2);
      expect(() => decryptSecret(`v2:${iv}:${shortTag}:${cipher}`, SALT)).toThrow(
        'Invalid encrypted format',
      );
    });

    it('throws when the tag is removed', () => {
      const { iv, cipher } = split(encryptSecret(PLAINTEXT, SALT));
      expect(() => decryptSecret(`v2:${iv}::${cipher}`, SALT)).toThrow('Invalid encrypted format');
    });

    it('throws when the ciphertext is truncated or extended', () => {
      const { iv, tag, cipher } = split(encryptSecret(PLAINTEXT, SALT));
      expect(() => decryptSecret(`v2:${iv}:${tag}:${cipher.slice(0, -2)}`, SALT)).toThrow();
      expect(() => decryptSecret(`v2:${iv}:${tag}:${cipher}00`, SALT)).toThrow();
    });

    it('throws when decrypting with another salt', () => {
      const encrypted = encryptSecret(PLAINTEXT, 'salt-a');
      expect(() => decryptSecret(encrypted, 'salt-b')).toThrow();
    });

    it('throws when decrypting under another ENCRYPTION_KEY', () => {
      const encrypted = encryptSecret(PLAINTEXT, SALT);
      process.env.ENCRYPTION_KEY = 'another-encryption-key-0000000000';
      expect(() => decryptSecret(encrypted, SALT)).toThrow();
    });
  });

  // ── 3. Rows written by the old CBC code stay readable ────────────────────

  describe('legacy iv:cipher values', () => {
    // Produced by the AES-256-CBC version of encryptSecret (key SHA-256 of
    // ENCRYPTION_KEY + salt, here the test key above) with a fixed IV.
    const LEGACY_SAMPLE =
      '000102030405060708090a0b0c0d0e0f:58906f5bcac0a804c628fde15755114454ba8adf563a5a1f4925d8fe7a4495b5';

    it('still decrypts a value written by the old code to its plaintext', () => {
      expect(decryptSecret(LEGACY_SAMPLE, 'legacy-sample-owner')).toBe('legacy 🔐 secret value');
    });
  });

  // ── 3b. The current form is a fixed, documented stored format ────────────

  describe('fixed v2 sample', () => {
    // Built once with node:crypto alone, not with encryptSecret: key =
    // HMAC-SHA-256 under ENCRYPTION_KEY (the test key above) over
    // 'triologue/secrets/aes-256-gcm/v2' + NUL + salt, AES-256-GCM, 12-byte IV
    // 00..0b, 16-byte tag. Pins the key derivation: changing the purpose label or
    // the separator makes the stored rows of a deployment unreadable.
    const V2_SAMPLE =
      'v2:000102030405060708090a0b:4a44094ab97443be48899516f1db6c7f:dcf6a4d54d477194be0c99b9da7194a0cfe52ba6';

    it('decrypts a stored v2 value built outside the module to its plaintext', () => {
      expect(decryptSecret(V2_SAMPLE, 'fixed-sample-owner')).toBe('fixed v2 sample 🔐');
    });
  });

  // ── 4. A current-form value cannot be downgraded into the legacy path ───

  describe('downgrade of a v2 value into the old two-part form', () => {
    // Someone who knows the plaintext of a v2 value also knows the GCM keystream
    // block E_K(iv || 00000002). If the CBC path used the same key, a CBC value
    // with a plaintext of their choosing could be built from it: pick the CBC iv
    // so that (chosen padded block xor iv) equals that counter block, and the
    // keystream block is the matching CBC ciphertext. The test builds exactly
    // that forgery without the key; it must not decrypt to the chosen text.
    const KNOWN = 'a-known-plaintext-of-at-least-16-bytes';
    const CHOSEN = 'pwned';
    const SALT = 'owner-1';

    function forge(encrypted: string, known: string, chosen: string): string {
      const [, ivHex, , cipherHex] = encrypted.split(':');
      const keystreamBlock = Buffer.alloc(16);
      const knownBytes = Buffer.from(known, 'utf8');
      const cipherBytes = Buffer.from(cipherHex, 'hex');
      for (let i = 0; i < 16; i++) keystreamBlock[i] = knownBytes[i] ^ cipherBytes[i];
      const counterBlock = Buffer.concat([Buffer.from(ivHex, 'hex'), Buffer.from('00000002', 'hex')]);
      const padded = Buffer.alloc(16, 16 - chosen.length);
      Buffer.from(chosen, 'utf8').copy(padded);
      const forgedIv = Buffer.alloc(16);
      for (let i = 0; i < 16; i++) forgedIv[i] = padded[i] ^ counterBlock[i];
      return `${forgedIv.toString('hex')}:${keystreamBlock.toString('hex')}`;
    }

    function outcome(value: string): string | null {
      try {
        return decryptSecret(value, SALT);
      } catch {
        return null;
      }
    }

    it('does not turn a known plaintext into a CBC value with a chosen plaintext', () => {
      for (let i = 0; i < 20; i++) {
        const forged = forge(encryptSecret(KNOWN, SALT), KNOWN, CHOSEN);
        const result = outcome(forged);
        // A garbled value with valid padding is possible by chance, a throw is the
        // common result; the chosen text and the plaintext are never possible.
        expect(result).not.toBe(CHOSEN);
        expect(result).not.toBe(KNOWN);
      }
    });

    it.each([
      ['iv:tag', (iv: string, tag: string) => `${iv}:${tag}`],
      ['iv:cipher', (iv: string, _tag: string, c: string) => `${iv}:${c}`],
      ['tag:cipher', (_iv: string, tag: string, c: string) => `${tag}:${c}`],
      ['cipher:cipher', (_iv: string, _tag: string, c: string) => `${c}:${c}`],
    ])('a v2 value rewritten as %s never decrypts to its plaintext', (_label, rewrite) => {
      const [, iv, tag, cipher] = encryptSecret(KNOWN, SALT).split(':');
      const result = outcome(rewrite(iv, tag, cipher));
      expect(result).not.toBe(KNOWN);
    });
  });

  // ── 5. Malformed stored value throws ─────────────────────────────────────

  describe('malformed stored value', () => {
    function validV2(): string {
      return encryptSecret('value', 'salt');
    }

    it.each([
      ['an empty string', ''],
      ['no ":" separator', 'malformed-no-colon-at-all'],
      ['an empty part after ":"', 'onlyone:'],
      ['an empty part before ":"', ':something'],
      ['a valid hex iv and an empty ciphertext in the old form', 'aabbccddeeff00112233445566778899:'],
      ['an empty iv and a valid hex ciphertext in the old form', ':eeff0011'],
      ['non-hex characters in the old form', 'zzzz:yyyy'],
      ['text appended to a hex part of the old form', 'aabbccddeeff00112233445566778899:eeff0011zz'],
      ['an odd-length hex part of the old form', 'aabbccddeeff00112233445566778899:eeff001'],
      ['a third part after the old form', 'aabbccddeeff00112233445566778899:eeff0011:aabb'],
      ['the three-part integration token form', 'aabbccddeeff001122334455:aabbccddeeff00112233445566778899:eeff'],
    ])('throws "Invalid encrypted format" for %s', (_label, value) => {
      expect(() => decryptSecret(value, 'salt')).toThrow('Invalid encrypted format');
    });

    it.each([
      ['an unknown version marker', (v: string) => v.replace(/^v2:/, 'v3:')],
      ['an upper-case marker', (v: string) => v.replace(/^v2:/, 'V2:')],
      ['the marker dropped from the front', (v: string) => v.split(':').slice(1).join(':')],
      ['a fifth part', (v: string) => `${v}:aabb`],
      ['a missing ciphertext part', (v: string) => v.split(':').slice(0, 3).join(':')],
      ['text appended to the iv', (v: string) => v.replace(/^v2:([0-9a-f]+)/, 'v2:$1zz')],
      ['non-hex text in the tag', (v: string) => v.replace(/^(v2:[0-9a-f]+:)[0-9a-f]{2}/, '$1zz')],
      ['an odd-length ciphertext', (v: string) => `${v}0`],
      ['an iv of the wrong length', (v: string) => v.replace(/^v2:[0-9a-f]{2}/, 'v2:')],
    ])('throws "Invalid encrypted format" for a v2 value with %s', (_label, mutate) => {
      expect(() => decryptSecret(mutate(validV2()), 'salt')).toThrow('Invalid encrypted format');
    });
  });

  // ── 6. Missing ENCRYPTION_KEY throws ─────────────────────────────────────

  describe('missing ENCRYPTION_KEY', () => {
    it('encryptSecret throws when ENCRYPTION_KEY is absent', () => {
      delete process.env.ENCRYPTION_KEY;
      expect(() => encryptSecret('value', 'salt')).toThrow('ENCRYPTION_KEY is not configured');
    });

    it('decryptSecret throws when ENCRYPTION_KEY is absent', () => {
      const current = encryptSecret('value', 'salt');
      delete process.env.ENCRYPTION_KEY;
      // Even a structurally valid string, in either form, must not proceed without the key.
      expect(() => decryptSecret(current, 'salt')).toThrow('ENCRYPTION_KEY is not configured');
      expect(() => decryptSecret('aabbccdd:eeff0011', 'salt')).toThrow(
        'ENCRYPTION_KEY is not configured',
      );
      // The key is checked before the value is looked at.
      expect(() => decryptSecret('malformed-no-colon-at-all', 'salt')).toThrow(
        'ENCRYPTION_KEY is not configured',
      );
    });
  });
});
