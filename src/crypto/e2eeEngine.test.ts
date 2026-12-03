import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSafetyNumber,
  decryptCloudBackup,
  decryptE2eePayload,
  decryptE2eePayloadForRecipient,
  decryptMediaAttachment,
  deriveSessionAesKey,
  encryptCloudBackup,
  encryptE2eePayloadForRecipients,
  encryptE2eePayload,
  encryptMediaAttachment,
  generate64DigitRecoveryKey,
  generateEcdhKeyBundle,
} from './e2eeEngine';
import {
  createLiveKitCallKeyEnvelope,
  decryptLiveKitCallKeyEnvelope,
} from './liveKitCallKey';

test('per-recipient E2EE envelopes decrypt only for addressed recipients', async () => {
  const alice = await generateEcdhKeyBundle();
  const bob = await generateEcdhKeyBundle();
  const carol = await generateEcdhKeyBundle();
  const payload = await encryptE2eePayloadForRecipients({
    plaintext: JSON.stringify({ text: 'Pesan rahasia', captionTag: 'pribadi' }),
    aad: 'conversation:message:123:v2',
    recipients: [
      { uid: 'alice', publicKeyJwk: alice.publicKeyJwk },
      { uid: 'bob', publicKeyJwk: bob.publicKeyJwk },
    ],
  });

  test('LiveKit call key envelopes bind the media key to this call and only its recipients', async () => {
    const alice = await generateEcdhKeyBundle();
    const bob = await generateEcdhKeyBundle();
    const mallory = await generateEcdhKeyBundle();
    const { envelope, key } = await createLiveKitCallKeyEnvelope('call-room-123', [
      { uid: 'alice', publicKeyJwk: alice.publicKeyJwk },
      { uid: 'bob', publicKeyJwk: bob.publicKeyJwk },
    ]);

    assert.equal(
      await decryptLiveKitCallKeyEnvelope({
        callId: 'call-room-123',
        envelope,
        recipientUid: 'bob',
        identityPrivateKey: bob.keyPair.privateKey,
      }),
      key
    );
    await assert.rejects(() =>
      decryptLiveKitCallKeyEnvelope({
        callId: 'different-call',
        envelope,
        recipientUid: 'bob',
        identityPrivateKey: bob.keyPair.privateKey,
      })
    );
    await assert.rejects(() =>
      decryptLiveKitCallKeyEnvelope({
        callId: 'call-room-123',
        envelope,
        recipientUid: 'mallory',
        identityPrivateKey: mallory.keyPair.privateKey,
      })
    );
  });

  assert.equal(payload.encryptionVersion, 2);
  assert.equal(payload.keyEnvelopes.length, 2);
  assert.equal(payload.ciphertextBase64.includes('Pesan rahasia'), false);
  assert.equal(
    await decryptE2eePayloadForRecipient({
      payload,
      recipientUid: 'bob',
      identityPrivateKey: bob.keyPair.privateKey,
    }),
    JSON.stringify({ text: 'Pesan rahasia', captionTag: 'pribadi' })
  );
  await assert.rejects(() =>
    decryptE2eePayloadForRecipient({
      payload,
      recipientUid: 'carol',
      identityPrivateKey: carol.keyPair.privateKey,
    })
  );
});

test('device key transfer payload stays encrypted unless its separate transfer secret is supplied', async () => {
  const identity = await generateEcdhKeyBundle();
  const privateJwk = await globalThis.crypto.subtle.exportKey(
    'jwk',
    identity.keyPair.privateKey
  );
  const transferSecret = generate64DigitRecoveryKey();
  const encrypted = await encryptCloudBackup(
    JSON.stringify({
      privateJwk,
      publicJwk: identity.publicKeyJwk,
      fingerprintHex: identity.fingerprintHex,
    }),
    transferSecret
  );

  assert.equal(encrypted.ciphertextBase64.includes(privateJwk.d ?? ''), false);
  const restored = JSON.parse(await decryptCloudBackup(encrypted, transferSecret)) as {
    fingerprintHex: string;
  };
  assert.equal(restored.fingerprintHex, identity.fingerprintHex);
  await assert.rejects(() => decryptCloudBackup(encrypted, generate64DigitRecoveryKey()));
});

test('ECDH + HKDF + AES-256-GCM round-trip encrypts, decrypts, and rejects tampered ciphertext', async () => {
  const alice = await generateEcdhKeyBundle();
  const bob = await generateEcdhKeyBundle();

  const aliceSessionKey = await deriveSessionAesKey(
    alice.keyPair.privateKey,
    bob.keyPair.publicKey,
    'conv-test'
  );
  const bobSessionKey = await deriveSessionAesKey(
    bob.keyPair.privateKey,
    alice.keyPair.publicKey,
    'conv-test'
  );

  const envelope = await encryptE2eePayload({
    key: aliceSessionKey,
    plaintext: 'Halo Handrawina E2EE rahasia!',
    aad: 'conv-test:alice',
    protocol: 'Signal-DoubleRatchet',
    ratchetStep: 1,
  });

  assert.equal(envelope.algorithm, 'AES-256-GCM');
  assert.notEqual(envelope.ciphertextBase64, 'Halo Handrawina E2EE rahasia!');

  const decrypted = await decryptE2eePayload(bobSessionKey, envelope);
  assert.equal(decrypted, 'Halo Handrawina E2EE rahasia!');

  // Tamper AAD -> must fail authentication
  await assert.rejects(
    () => decryptE2eePayload(bobSessionKey, { ...envelope, aad: 'conv-test:mallory' }),
    /OperationError|unable to authenticate|The operation failed/i
  );
});

test('computeSafetyNumber is symmetric and formatted as 12 groups of 5 digits', async () => {
  const numAB = await computeSafetyNumber('aaaa1111bbbb2222', 'cccc3333dddd4444');
  const numBA = await computeSafetyNumber('cccc3333dddd4444', 'aaaa1111bbbb2222');

  assert.equal(numAB, numBA);
  const groups = numAB.split(' ');
  assert.equal(groups.length, 12);
  for (const g of groups) {
    assert.match(g, /^\d{5}$/);
  }
});

test('cloud backup PBKDF2 + AES-256-GCM round-trip and 64-digit recovery key format', async () => {
  const key64 = generate64DigitRecoveryKey();
  assert.equal(key64.length, 64);
  assert.match(key64, /^[0-9A-F]{64}$/);

  const snapshot = JSON.stringify({ messages: 42, app: 'Handrawina' });
  const encrypted = await encryptCloudBackup(snapshot, 'RahasiaKuat#2026');
  const restored = await decryptCloudBackup(encrypted, 'RahasiaKuat#2026');
  assert.equal(restored, snapshot);

  await assert.rejects(() => decryptCloudBackup(encrypted, 'KataSandiSalah'));
});

test('media attachments are authenticated and decrypt only with their original key and context', async () => {
  const plaintext = new TextEncoder().encode('private attachment bytes');
  const aad = 'conversation_1:attachment:message_1:sender:alice:v1';
  const encrypted = await encryptMediaAttachment({ plaintext, aad });
  const decrypted = await decryptMediaAttachment({
    ciphertext: encrypted.ciphertext,
    fileKeyBase64: encrypted.fileKeyBase64,
    ivBase64: encrypted.ivBase64,
    aad,
  });

  assert.deepEqual(decrypted, plaintext);
  await assert.rejects(() =>
    decryptMediaAttachment({
      ciphertext: encrypted.ciphertext,
      fileKeyBase64: encrypted.fileKeyBase64,
      ivBase64: encrypted.ivBase64,
      aad: `${aad}:changed`,
    })
  );
  await assert.rejects(() =>
    decryptMediaAttachment({
      ciphertext: encrypted.ciphertext,
      fileKeyBase64: encrypted.fileKeyBase64.slice(0, -4) + 'AAAA',
      ivBase64: encrypted.ivBase64,
      aad,
    })
  );
});
