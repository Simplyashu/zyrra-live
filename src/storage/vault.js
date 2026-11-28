/**
 * Zero-backend WebCrypto AES-GCM + PBKDF2 vault for locked Zyrra Ashram builds.
 * Binary format: [16-byte salt][12-byte iv][ciphertext + 16-byte GCM auth tag].
 */

const ITERATIONS = 100000;
const encoder = new TextEncoder();

export async function deriveVaultKey(passcode, saltBytes) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(passcode || '')),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

export async function decryptVaultBytes(encryptedUint8Array, passcode) {
  if (!(encryptedUint8Array instanceof Uint8Array) || encryptedUint8Array.byteLength < 29 || !passcode) {
    throw new Error('Invalid unlock code');
  }
  const salt = encryptedUint8Array.subarray(0, 16);
  const iv = encryptedUint8Array.subarray(16, 28);
  const ciphertext = encryptedUint8Array.subarray(28);
  try {
    const key = await deriveVaultKey(passcode, salt);
    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertext
    );
    return new Uint8Array(plainBuffer);
  } catch {
    throw new Error('Invalid unlock code');
  }
}
