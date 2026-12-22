const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

/**
 * Resolve the 32-byte encryption key for a given key version.
 * Supports key rotation via GST_CREDENTIAL_ENCRYPTION_KEY_V<n> env vars.
 */
function getKeyForVersion(version = 1) {
  const v = Number(version) || 1;
  const rawKey =
    process.env[`GST_CREDENTIAL_ENCRYPTION_KEY_V${v}`] ||
    (v === 1 ? process.env.GST_CREDENTIAL_ENCRYPTION_KEY : null);

  if (rawKey) {
    // Support 64-char hex or base64 or arbitrary passphrase hashed to 32 bytes
    if (/^[0-9a-fA-F]{64}$/.test(rawKey.trim())) {
      return Buffer.from(rawKey.trim(), 'hex');
    }
    const b64 = Buffer.from(rawKey.trim(), 'base64');
    if (b64.length === 32) {
      return b64;
    }
    return crypto.createHash('sha256').update(rawKey).digest();
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      `GST_CREDENTIAL_ENCRYPTION_KEY (or _V${v}) is required in production to encrypt GST API credentials.`
    );
  }

  // Non-production fallback so local dev and Jest tests work without extra setup
  const devSeed = process.env.JWT_SECRET || 'cliks-local-dev-gst-key-do-not-use-in-prod';
  return crypto.createHash('sha256').update(`${devSeed}:v${v}`).digest();
}

function getActiveKeyVersion() {
  const v = Number(process.env.GST_CREDENTIAL_KEY_VERSION || 1);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
}

/**
 * Encrypt a plaintext secret using AES-256-GCM.
 * Returns null if input is empty/null.
 * Format: v<version>:<iv_b64>:<tag_b64>:<cipher_b64>
 */
function encryptSecret(plaintext, keyVersion = getActiveKeyVersion()) {
  if (plaintext === undefined || plaintext === null || plaintext === '') {
    return null;
  }
  const key = getKeyForVersion(keyVersion);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v${keyVersion}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted secret.
 */
function decryptSecret(ciphertext) {
  if (!ciphertext || typeof ciphertext !== 'string') {
    return null;
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || !parts[0].startsWith('v')) {
    throw new Error('Invalid encrypted credential format');
  }
  const version = Number(parts[0].slice(1));
  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const encrypted = Buffer.from(parts[3], 'base64');

  const key = getKeyForVersion(version);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Re-encrypt a secret under the current active key version (key rotation helper).
 */
function rotateSecret(ciphertext, targetVersion = getActiveKeyVersion()) {
  if (!ciphertext) return null;
  const plain = decryptSecret(ciphertext);
  return encryptSecret(plain, targetVersion);
}

/**
 * Mask a secret or username for safe display/logging.
 */
function maskSecret(value, visibleChars = 2) {
  if (!value || typeof value !== 'string') return '';
  if (value.length <= visibleChars * 2) return '••••••';
  return `${value.slice(0, visibleChars)}${'•'.repeat(Math.max(4, value.length - visibleChars * 2))}${value.slice(-visibleChars)}`;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  rotateSecret,
  getActiveKeyVersion,
  maskSecret
};
