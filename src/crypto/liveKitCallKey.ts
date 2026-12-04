import type { WrappedContentKey } from '../types/handrawina';
import {
  bytesToBase64,
  decryptE2eePayloadForRecipient,
  encryptE2eePayloadForRecipients,
  type E2eeRecipient,
} from './e2eeEngine';

export interface LiveKitCallKeyEnvelope {
  encryptionVersion: 2;
  cipherAlgorithm: 'AES-256-GCM';
  cipherProtocol: 'ECDH-ES+A256GCM';
  cipherIvBase64: string;
  ciphertextBase64: string;
  cipherAad: string;
  keyEnvelopes: WrappedContentKey[];
}

export async function createLiveKitCallKeyEnvelope(
  callId: string,
  recipients: E2eeRecipient[]
): Promise<{ envelope: LiveKitCallKeyEnvelope; key: string }> {
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = bytesToBase64(keyBytes);
  const envelope = await wrapLiveKitCallKeyEnvelope(callId, key, recipients);
  return { envelope, key };
}

export async function wrapLiveKitCallKeyEnvelope(
  callId: string,
  key: string,
  recipients: E2eeRecipient[]
): Promise<LiveKitCallKeyEnvelope> {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new Error('Kunci media panggilan tidak valid.');
  }
  const encrypted = await encryptE2eePayloadForRecipients({
    plaintext: key,
    aad: `handrawina:livekit:call:${callId}:key:v1`,
    recipients,
  });
  return encrypted;
}

export async function decryptLiveKitCallKeyEnvelope(params: {
  callId: string;
  envelope: LiveKitCallKeyEnvelope;
  recipientUid: string;
  identityPrivateKey: CryptoKey;
}): Promise<string> {
  const expectedAad = `handrawina:livekit:call:${params.callId}:key:v1`;
  if (
    params.envelope.encryptionVersion !== 2 ||
    params.envelope.cipherAlgorithm !== 'AES-256-GCM' ||
    params.envelope.cipherProtocol !== 'ECDH-ES+A256GCM' ||
    params.envelope.cipherAad !== expectedAad
  ) {
    throw new Error('Envelope kunci panggilan tidak valid atau tidak cocok dengan panggilan ini.');
  }

  const key = await decryptE2eePayloadForRecipient({
    payload: params.envelope,
    recipientUid: params.recipientUid,
    identityPrivateKey: params.identityPrivateKey,
  });
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new Error('Kunci media panggilan yang diterima tidak valid.');
  }
  return key;
}

export function isLiveKitCallKeyEnvelope(value: unknown): value is LiveKitCallKeyEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as Record<string, unknown>;
  return (
    envelope.encryptionVersion === 2 &&
    envelope.cipherAlgorithm === 'AES-256-GCM' &&
    envelope.cipherProtocol === 'ECDH-ES+A256GCM' &&
    typeof envelope.cipherIvBase64 === 'string' &&
    typeof envelope.ciphertextBase64 === 'string' &&
    typeof envelope.cipherAad === 'string' &&
    Array.isArray(envelope.keyEnvelopes) &&
    envelope.keyEnvelopes.every((item) => {
      if (!item || typeof item !== 'object') return false;
      const keyEnvelope = item as Record<string, unknown>;
      const ephemeralPublicKeyJwk = keyEnvelope.ephemeralPublicKeyJwk;
      return (
        typeof keyEnvelope.recipientUid === 'string' &&
        typeof keyEnvelope.ivBase64 === 'string' &&
        typeof keyEnvelope.ciphertextBase64 === 'string' &&
        !!ephemeralPublicKeyJwk &&
        typeof ephemeralPublicKeyJwk === 'object' &&
        typeof (ephemeralPublicKeyJwk as JsonWebKey).x === 'string' &&
        typeof (ephemeralPublicKeyJwk as JsonWebKey).y === 'string'
      );
    })
  );
}
