import crypto from 'crypto';
import { GCM_AUTH_TAG_LENGTH, GCM_IV_LENGTH, gcmDecrypt, gcmEncrypt } from './gcm';

// Stored forms of an encrypted secret:
//
//   current  `v2:<iv>:<tag>:<ciphertext>`  AES-256-GCM, hex parts. The marker
//            `v2` contains a non-hex character, so no row in the old form can
//            carry it.
//   legacy   `<iv>:<ciphertext>`           AES-256-CBC, hex parts, no integrity
//            check. Still readable so existing rows need no data migration;
//            nothing writes it any more.
//
// The two forms use two different keys derived from ENCRYPTION_KEY and the
// salt. The key of the current form is never used by the legacy CBC path:
// sharing one key would let somebody who knows the plaintext of a current-form
// value turn its GCM keystream into a CBC value with a plaintext of their
// choice (the CTR keystream block is E_K(counter), and CBC encrypts
// E_K(plaintext xor iv), so a chosen iv makes the two meet).
//
// Residual, accepted: as long as legacy rows stay readable, somebody with write
// access to the database can still tamper with a legacy row (CBC detects
// nothing) or put a legacy-form value in the place of a current-form one,
// including an older value of the same owner. Saving a secret again rewrites it
// in the current form; closing this fully needs the legacy path removed after
// every row has been re-saved.

const LEGACY_ALGORITHM = 'aes-256-cbc';
const VERSION = 'v2';
const KEY_PURPOSE = 'triologue/secrets/aes-256-gcm/v2';

function getEncryptionKey(): string {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) {
    throw new Error('ENCRYPTION_KEY is not configured');
  }
  return key;
}

function deriveLegacyKey(salt: string): Buffer {
  return crypto.createHash('sha256').update(getEncryptionKey() + salt).digest();
}

// HMAC under ENCRYPTION_KEY over a fixed purpose label and the salt: a
// different construction from the legacy key, so the two never coincide.
function deriveCurrentKey(salt: string): Buffer {
  return crypto
    .createHmac('sha256', getEncryptionKey())
    .update(KEY_PURPOSE + '\0' + salt)
    .digest();
}

// Buffer.from(x, 'hex') stops silently at the first invalid character, so the
// parts are checked before they are decoded. An empty part is a valid empty
// buffer here; callers refuse it where it is not allowed.
function strictHex(part: string): Buffer | null {
  if (part.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(part)) return null;
  return Buffer.from(part, 'hex');
}

export function encryptSecret(value: string, salt: string): string {
  const key = deriveCurrentKey(salt);
  const { iv, authTag, ciphertext } = gcmEncrypt(key, value);
  return [VERSION, iv.toString('hex'), authTag.toString('hex'), ciphertext.toString('hex')].join(':');
}

export function decryptSecret(encrypted: string, salt: string): string {
  // Fail on a missing key before looking at the value.
  getEncryptionKey();
  const parts = encrypted.split(':');
  if (parts.length === 4 && parts[0] === VERSION) return decryptCurrent(parts, salt);
  if (parts.length === 2) return decryptLegacy(parts, salt);
  throw new Error('Invalid encrypted format');
}

function decryptCurrent(parts: string[], salt: string): string {
  const iv = strictHex(parts[1]);
  const authTag = strictHex(parts[2]);
  const ciphertext = strictHex(parts[3]);
  if (
    !iv ||
    !authTag ||
    !ciphertext ||
    iv.length !== GCM_IV_LENGTH ||
    authTag.length !== GCM_AUTH_TAG_LENGTH
  ) {
    throw new Error('Invalid encrypted format');
  }
  return gcmDecrypt(deriveCurrentKey(salt), { iv, authTag, ciphertext });
}

// Legacy `iv:ciphertext` rows. CBC has no integrity check, so as long as this
// path exists somebody with database write access can still tamper with an old
// row, or put an old-form value in the place of a current-form one; saving a
// secret again rewrites it in the current form.
function decryptLegacy(parts: string[], salt: string): string {
  const iv = strictHex(parts[0]);
  const ciphertext = strictHex(parts[1]);
  if (!iv || !ciphertext || iv.length === 0 || ciphertext.length === 0) {
    throw new Error('Invalid encrypted format');
  }
  const decipher = crypto.createDecipheriv(LEGACY_ALGORITHM, deriveLegacyKey(salt), iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
