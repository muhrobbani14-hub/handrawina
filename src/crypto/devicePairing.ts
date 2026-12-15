const encoder = new TextEncoder();

export interface EncryptedDevicePairingEnvelope {
  ephemeralPublicKeyJwk: JsonWebKey;
  ivBase64: string;
  ciphertextBase64: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function derivePairingKey(
  privateKey: CryptoKey,
  peerPublicKeyJwk: JsonWebKey,
  code: string
): Promise<CryptoKey> {
  const peerPublicKey = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256
  );
  const material = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(code),
      info: encoder.encode('handrawina-device-pairing-v1'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function generateDevicePairingKey(): Promise<{
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  return {
    publicKeyJwk: await crypto.subtle.exportKey('jwk', pair.publicKey),
    privateKeyJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
}

export async function encryptDevicePairingPayload(
  targetPublicKeyJwk: JsonWebKey,
  code: string,
  payload: unknown
): Promise<EncryptedDevicePairingEnvelope> {
  const ephemeralPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const ephemeralPublicKeyJwk = await crypto.subtle.exportKey('jwk', ephemeralPair.publicKey);
  const key = await derivePairingKey(ephemeralPair.privateKey, targetPublicKeyJwk, code);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(code) },
    key,
    encoder.encode(JSON.stringify(payload))
  );
  return {
    ephemeralPublicKeyJwk,
    ivBase64: toBase64(iv),
    ciphertextBase64: toBase64(new Uint8Array(ciphertext)),
  };
}

export async function decryptDevicePairingPayload<T>(params: {
  privateKeyJwk: JsonWebKey;
  peerPublicKeyJwk: JsonWebKey;
  code: string;
  ivBase64: string;
  ciphertextBase64: string;
}): Promise<T> {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    params.privateKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const key = await derivePairingKey(privateKey, params.peerPublicKeyJwk, params.code);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64(params.ivBase64).buffer as ArrayBuffer,
      additionalData: encoder.encode(params.code),
    },
    key,
    fromBase64(params.ciphertextBase64).buffer as ArrayBuffer
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
