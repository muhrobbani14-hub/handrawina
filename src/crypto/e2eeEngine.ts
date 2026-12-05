import type { EncryptedEnvelope, WrappedContentKey } from '../types/handrawina';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface E2eeRecipient {
  uid: string;
  publicKeyJwk: JsonWebKey;
}

export interface RecipientEncryptedPayload {
  encryptionVersion: 2;
  cipherAlgorithm: 'AES-256-GCM';
  cipherProtocol: 'ECDH-ES+A256GCM';
  cipherIvBase64: string;
  ciphertextBase64: string;
  cipherAad: string;
  keyEnvelopes: WrappedContentKey[];
}

function getSubtle(): SubtleCrypto {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error('Web Crypto SubtleCrypto API tidak tersedia di lingkungan ini.');
  }
  return cryptoApi.subtle;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  const binaryParts: string[] = [];
  const conversionChunkSize = 32 * 1024;
  for (let offset = 0; offset < bytes.length; offset += conversionChunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + conversionChunkSize, bytes.length));
    binaryParts.push(String.fromCharCode(...chunk));
  }
  return btoa(binaryParts.join(''));
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function encryptMediaAttachment(params: {
  plaintext: Uint8Array;
  aad: string;
}): Promise<{ ciphertext: Uint8Array; fileKeyBase64: string; ivBase64: string }> {
  const subtle = getSubtle();
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = await subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(params.aad),
    },
    key,
    params.plaintext as BufferSource
  );
  return {
    ciphertext: new Uint8Array(encrypted),
    fileKeyBase64: bytesToBase64(keyBytes),
    ivBase64: bytesToBase64(iv),
  };
}

export async function decryptMediaAttachment(params: {
  ciphertext: Uint8Array;
  fileKeyBase64: string;
  ivBase64: string;
  aad: string;
}): Promise<Uint8Array> {
  const keyBytes = base64ToBytes(params.fileKeyBase64);
  const iv = base64ToBytes(params.ivBase64);
  if (keyBytes.byteLength !== 32 || iv.byteLength !== 12 || params.ciphertext.byteLength < 16) {
    throw new Error('Metadata atau ciphertext lampiran tidak valid.');
  }
  const key = await getSubtle().importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const decrypted = await getSubtle().decrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(params.aad),
    },
    key,
    params.ciphertext as BufferSource
  );
  return new Uint8Array(decrypted);
}

export interface MediaAttachmentChunkCryptoContext {
  key: CryptoKey;
  fileKeyBase64: string;
  ivBase64: string;
}

export async function createMediaAttachmentChunkCryptoContext(): Promise<MediaAttachmentChunkCryptoContext> {
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = await getSubtle().importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const ivBytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  return { key, fileKeyBase64: bytesToBase64(keyBytes), ivBase64: bytesToBase64(ivBytes) };
}

export async function importMediaAttachmentChunkKey(fileKeyBase64: string): Promise<CryptoKey> {
  const keyBytes = base64ToBytes(fileKeyBase64);
  if (keyBytes.byteLength !== 32) throw new Error('Kunci lampiran tidak valid.');
  return getSubtle().importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

function deriveAttachmentChunkIv(ivBase64: string, chunkIndex: number): Uint8Array {
  const baseIv = base64ToBytes(ivBase64);
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffffffff || baseIv.byteLength !== 12) {
    throw new Error('Indeks atau IV bagian lampiran tidak valid.');
  }
  const iv = new Uint8Array(12);
  iv.set(baseIv.subarray(0, 8));
  new DataView(iv.buffer).setUint32(8, chunkIndex, false);
  return iv;
}

export async function encryptMediaAttachmentChunk(params: {
  plaintext: Uint8Array;
  context: MediaAttachmentChunkCryptoContext;
  aad: string;
  chunkIndex: number;
}): Promise<Uint8Array> {
  if (params.plaintext.byteLength === 0) throw new Error('Bagian lampiran kosong.');
  const iv = deriveAttachmentChunkIv(params.context.ivBase64, params.chunkIndex);
  const encrypted = await getSubtle().encrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(`${params.aad}:chunk:${params.chunkIndex}`),
    },
    params.context.key,
    params.plaintext as BufferSource
  );
  return new Uint8Array(encrypted);
}

export async function decryptMediaAttachmentChunk(params: {
  ciphertext: Uint8Array;
  fileKeyBase64: string;
  ivBase64: string;
  aad: string;
  chunkIndex: number;
  key?: CryptoKey;
}): Promise<Uint8Array> {
  if (params.ciphertext.byteLength < 17) throw new Error('Ciphertext bagian lampiran tidak valid.');
  const key = params.key ?? await importMediaAttachmentChunkKey(params.fileKeyBase64);
  const iv = deriveAttachmentChunkIv(params.ivBase64, params.chunkIndex);
  const decrypted = await getSubtle().decrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(`${params.aad}:chunk:${params.chunkIndex}`),
    },
    key,
    params.ciphertext as BufferSource
  );
  return new Uint8Array(decrypted);
}

export interface IdentityKeyBundle {
  keyPair: CryptoKeyPair;
  publicKeyJwk: JsonWebKey;
  fingerprintHex: string;
}

/**
 * Generates an ECDH P-256 Identity / Prekey pair using real Web Crypto API.
 */
export async function generateEcdhKeyBundle(): Promise<IdentityKeyBundle> {
  const subtle = getSubtle();
  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const publicKeyJwk = await subtle.exportKey('jwk', keyPair.publicKey);
  const rawPub = await subtle.exportKey('raw', keyPair.publicKey);
  const digest = await subtle.digest('SHA-256', rawPub);
  const fingerprintHex = bytesToHex(new Uint8Array(digest)).slice(0, 32);

  return { keyPair, publicKeyJwk, fingerprintHex };
}

/**
 * Derives an AES-256-GCM session key using ECDH shared secret + HKDF-SHA256.
 */
export async function deriveSessionAesKey(
  localPrivateKey: CryptoKey,
  remotePublicKey: CryptoKey,
  infoLabel: string
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const sharedBits = await subtle.deriveBits(
    { name: 'ECDH', public: remotePublicKey },
    localPrivateKey,
    256
  );
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);

  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode('Handrawina-Signal-X3DH-v1'),
      info: textEncoder.encode(infoLabel),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Derives a deterministic conversation/session AES-256-GCM key from a shared room secret
 * or ratchet chain seed (used for multi-tab WebSocket E2EE rooms and Sender Keys).
 */
export async function deriveConversationKey(
  secretSeed: string,
  epoch: number
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const seedHash = await subtle.digest(
    'SHA-256',
    textEncoder.encode(`Handrawina-E2EE::${secretSeed}::epoch-${epoch}`)
  );
  return subtle.importKey('raw', seedHash, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Encrypts plaintext into an authenticated AES-256-GCM envelope.
 */
export async function encryptE2eePayload(params: {
  key: CryptoKey;
  plaintext: string;
  aad: string;
  protocol: EncryptedEnvelope['protocol'];
  ratchetStep: number;
  senderKeyEpoch?: number;
}): Promise<EncryptedEnvelope> {
  const subtle = getSubtle();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: textEncoder.encode(params.aad),
    },
    params.key,
    textEncoder.encode(params.plaintext)
  );

  return {
    algorithm: 'AES-256-GCM',
    protocol: params.protocol,
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(new Uint8Array(encrypted)),
    ratchetStep: params.ratchetStep,
    senderKeyEpoch: params.senderKeyEpoch,
    aad: params.aad,
  };
}

/**
 * Decrypts and authenticates an AES-256-GCM envelope. Throws if tampered.
 */
export async function decryptE2eePayload(
  key: CryptoKey,
  envelope: EncryptedEnvelope
): Promise<string> {
  const subtle = getSubtle();
  const iv = base64ToBytes(envelope.ivBase64);
  const ciphertext = base64ToBytes(envelope.ciphertextBase64);

  const decrypted = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(envelope.aad),
    },
    key,
    ciphertext as BufferSource
  );
  return textDecoder.decode(decrypted);
}

export async function encryptE2eePayloadForRecipients(params: {
  plaintext: string;
  aad: string;
  recipients: E2eeRecipient[];
}): Promise<RecipientEncryptedPayload> {
  const uniqueRecipients = Array.from(
    new Map(params.recipients.map((recipient) => [recipient.uid, recipient])).values()
  );
  if (uniqueRecipients.length === 0) {
    throw new Error('Pesan E2EE harus memiliki minimal satu penerima berkunci publik.');
  }

  const subtle = getSubtle();
  const contentKeyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const contentKey = await subtle.importKey(
    'raw',
    contentKeyBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const contentEnvelope = await encryptE2eePayload({
    key: contentKey,
    plaintext: params.plaintext,
    aad: params.aad,
    protocol: 'ECDH-ES+A256GCM',
    ratchetStep: 1,
  });

  const keyEnvelopes = await Promise.all(
    uniqueRecipients.map(async ({ uid, publicKeyJwk }) => {
      if (!uid || !publicKeyJwk.x || !publicKeyJwk.y) {
        throw new Error(`Kunci publik penerima ${uid || 'tidak dikenal'} tidak valid.`);
      }
      const ephemeralPair = await subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveKey', 'deriveBits']
      );
      const ephemeralPublicKeyJwk = await subtle.exportKey('jwk', ephemeralPair.publicKey);
      const recipientPublicKey = await subtle.importKey(
        'jwk',
        { kty: 'EC', crv: 'P-256', x: publicKeyJwk.x, y: publicKeyJwk.y, ext: true },
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      const keyAad = `${params.aad}:key:${uid}`;
      const wrappingKey = await deriveSessionAesKey(
        ephemeralPair.privateKey,
        recipientPublicKey,
        keyAad
      );
      const wrapped = await encryptE2eePayload({
        key: wrappingKey,
        plaintext: bytesToBase64(contentKeyBytes),
        aad: keyAad,
        protocol: 'ECDH-ES+A256GCM',
        ratchetStep: 1,
      });

      return {
        recipientUid: uid,
        ephemeralPublicKeyJwk,
        ivBase64: wrapped.ivBase64,
        ciphertextBase64: wrapped.ciphertextBase64,
      };
    })
  );

  return {
    encryptionVersion: 2,
    cipherAlgorithm: 'AES-256-GCM',
    cipherProtocol: 'ECDH-ES+A256GCM',
    cipherIvBase64: contentEnvelope.ivBase64,
    ciphertextBase64: contentEnvelope.ciphertextBase64,
    cipherAad: params.aad,
    keyEnvelopes,
  };
}

export async function decryptE2eePayloadForRecipient(params: {
  payload: RecipientEncryptedPayload;
  recipientUid: string;
  identityPrivateKey: CryptoKey;
}): Promise<string> {
  const keyEnvelope = params.payload.keyEnvelopes.find(
    (envelope) => envelope.recipientUid === params.recipientUid
  );
  if (!keyEnvelope) {
    throw new Error('Tidak ada kunci pesan yang ditujukan ke perangkat ini.');
  }

  const ephemeralPublicKey = await getSubtle().importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: keyEnvelope.ephemeralPublicKeyJwk.x,
      y: keyEnvelope.ephemeralPublicKeyJwk.y,
      ext: true,
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const keyAad = `${params.payload.cipherAad}:key:${params.recipientUid}`;
  const wrappingKey = await deriveSessionAesKey(
    params.identityPrivateKey,
    ephemeralPublicKey,
    keyAad
  );
  const contentKeyBase64 = await decryptE2eePayload(wrappingKey, {
    algorithm: 'AES-256-GCM',
    protocol: 'ECDH-ES+A256GCM',
    ivBase64: keyEnvelope.ivBase64,
    ciphertextBase64: keyEnvelope.ciphertextBase64,
    ratchetStep: 1,
    aad: keyAad,
  });
  const contentKey = await getSubtle().importKey(
    'raw',
    base64ToBytes(contentKeyBase64) as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );

  return decryptE2eePayload(contentKey, {
    algorithm: params.payload.cipherAlgorithm,
    protocol: params.payload.cipherProtocol,
    ivBase64: params.payload.cipherIvBase64,
    ciphertextBase64: params.payload.ciphertextBase64,
    ratchetStep: 1,
    aad: params.payload.cipherAad,
  });
}

/**
 * Computes a Signal-style 60-digit Safety Number (12 groups of 5 digits)
 * from two parties' public key fingerprints (sorted canonically so both sides match).
 */
export async function computeSafetyNumber(
  localFingerprint: string,
  remoteFingerprint: string
): Promise<string> {
  const subtle = getSubtle();
  const ordered = [localFingerprint.toLowerCase(), remoteFingerprint.toLowerCase()].sort();
  const digest = await subtle.digest(
    'SHA-256',
    textEncoder.encode(`HandrawinaSafetyV1::${ordered[0]}::${ordered[1]}`)
  );
  const bytes = new Uint8Array(digest);
  const groups: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const offset = (i * 2) % (bytes.length - 2);
    const val = ((bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2]) % 100000;
    groups.push(String(val).padStart(5, '0'));
  }
  return groups.join(' ');
}

/**
 * Generates a 64-character hexadecimal (256-bit) Root Backup Key.
 */
export function generate64DigitRecoveryKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return bytesToHex(bytes).toUpperCase();
}

/**
 * Encrypts a JSON backup snapshot using PBKDF2-SHA256 + AES-256-GCM so the cloud
 * server only receives opaque ciphertext.
 */
export async function encryptCloudBackup(
  snapshotJson: string,
  secretPassphrase: string
): Promise<{ saltBase64: string; ivBase64: string; ciphertextBase64: string }> {
  const subtle = getSubtle();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));

  const keyMaterial = await subtle.importKey(
    'raw',
    textEncoder.encode(secretPassphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const encrypted = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    textEncoder.encode(snapshotJson)
  );

  return {
    saltBase64: bytesToBase64(salt),
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(new Uint8Array(encrypted)),
  };
}

/**
 * Decrypts a previously encrypted cloud backup blob using the user's passphrase/key.
 */
export async function decryptCloudBackup(
  payload: { saltBase64: string; ivBase64: string; ciphertextBase64: string },
  secretPassphrase: string
): Promise<string> {
  const subtle = getSubtle();
  const salt = base64ToBytes(payload.saltBase64);
  const iv = base64ToBytes(payload.ivBase64);
  const ciphertext = base64ToBytes(payload.ciphertextBase64);

  const keyMaterial = await subtle.importKey(
    'raw',
    textEncoder.encode(secretPassphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const decrypted = await subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    aesKey,
    ciphertext as BufferSource
  );
  return textDecoder.decode(decrypted);
}
