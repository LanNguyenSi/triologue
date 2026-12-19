import crypto from 'crypto';

/**
 * The one AES-256-GCM cipher step shared by `encryption.ts` (user and project
 * secrets) and `services/tokenManager.ts` (integration tokens). Only the cipher
 * is shared: each caller derives its own key and chooses its own stored format.
 */

const ALGORITHM = 'aes-256-gcm';

export const GCM_IV_LENGTH = 12;
export const GCM_AUTH_TAG_LENGTH = 16;

export interface GcmParts {
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
}

export function gcmEncrypt(key: Buffer, plaintext: string): GcmParts {
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: GCM_AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { iv, authTag: cipher.getAuthTag(), ciphertext };
}

/** Throws when the tag does not verify; never returns unauthenticated plaintext. */
export function gcmDecrypt(key: Buffer, parts: GcmParts): string {
  const decipher = crypto.createDecipheriv(ALGORITHM, key, parts.iv, {
    authTagLength: GCM_AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(parts.authTag);
  return decipher.update(parts.ciphertext, undefined, 'utf8') + decipher.final('utf8');
}
