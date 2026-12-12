import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { createLiveKitCallKeyEnvelope } from './src/crypto/liveKitCallKey';

const projectId = 'demo-handrawina-calls';

async function createPublicKeyJwk(): Promise<JsonWebKey> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  return crypto.subtle.exportKey('jwk', keyPair.publicKey);
}

test('Firestore Rules allow verified direct and group call creation, and deny unverified callers', async (t) => {
  const environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });

  await t.test('Firestore Rules authorize encrypted attachment chunks only for conversation members and sender', async () => {
    const conversationId = 'conversation_media_test';
    const messageId = 'message_media_test';
    const senderUid = 'media_sender';
    const recipientUid = 'media_recipient';
    const outsiderUid = 'media_outsider';
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'conversations', conversationId), {
        kind: 'direct',
        participantIds: [senderUid, recipientUid],
      });
    });

    const senderDb = environment
      .authenticatedContext(senderUid, { email_verified: true })
      .firestore();
    const message = {
      id: messageId,
      conversationId,
      senderId: senderUid,
      senderName: 'Sender',
      senderDeviceId: 'dev_primary_web',
      participantIds: [senderUid, recipientUid],
      kind: 'media',
      plaintext: '',
      cipherAlgorithm: 'AES-256-GCM',
      cipherProtocol: 'ECDH-ES+A256GCM',
      cipherIvBase64: 'AAAAAAAAAAAAAAAA',
      ciphertextBase64: 'YQ==',
      cipherAad: `${conversationId}:message:${messageId}:sender:${senderUid}:v2`,
      ratchetStep: 1,
      encryptionMode: 'ecdh-p256',
      voiceDurationSec: 0,
      mediaLabel: '',
      mediaSizeKb: 0,
      status: 'sent',
      timestampLabel: '12:00',
      clientTimestampMs: Date.now(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      encryptionVersion: 2,
      keyEnvelopes: [
        {
          recipientUid: senderUid,
          ephemeralPublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
          ivBase64: 'AAAAAAAAAAAAAAAA',
          ciphertextBase64: 'YQ==',
        },
        {
          recipientUid,
          ephemeralPublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
          ivBase64: 'AAAAAAAAAAAAAAAA',
          ciphertextBase64: 'YQ==',
        },
      ],
    };
    const messageRef = doc(senderDb, 'conversations', conversationId, 'messages', messageId);
    const senderChunkRef = doc(
      senderDb,
      'conversations',
      conversationId,
      'messages',
      messageId,
      'attachmentChunks',
      'chunk_0'
    );
    const lastSupportedChunkRef = doc(
      senderDb,
      'conversations',
      conversationId,
      'messages',
      messageId,
      'attachmentChunks',
      'chunk_255'
    );
    await assertSucceeds(setDoc(messageRef, message));
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(
        doc(context.firestore(), 'conversations', conversationId, 'messages', messageId),
        { attachmentUploadState: 'uploading' }
      );
    });
    await assertSucceeds(
      setDoc(senderChunkRef, { ciphertextBase64: 'Y2lwaGVy' })
    );
    await assertSucceeds(
      setDoc(lastSupportedChunkRef, { ciphertextBase64: 'Y2lwaGVy' })
    );

    const voiceMessageId = 'message_voice_test';
    const voiceMessageRef = doc(
      senderDb,
      'conversations',
      conversationId,
      'messages',
      voiceMessageId
    );
    const voiceChunkRef = doc(
      senderDb,
      'conversations',
      conversationId,
      'messages',
      voiceMessageId,
      'attachmentChunks',
      'chunk_0'
    );
    await assertSucceeds(setDoc(voiceMessageRef, {
      ...message,
      id: voiceMessageId,
      kind: 'voice',
      attachmentUploadState: 'uploading',
    }));
    await assertSucceeds(setDoc(voiceChunkRef, { ciphertextBase64: 'Y2lwaGVy' }));
    await assertSucceeds(
      updateDoc(voiceMessageRef, {
        attachmentUploadState: 'ready',
        updatedAt: serverTimestamp(),
      })
    );

    const atomicMessageId = 'message_atomic_attachment_test';
    const atomicMessageRef = doc(
      senderDb,
      'conversations',
      conversationId,
      'messages',
      atomicMessageId
    );
    const atomicChunkRef = doc(atomicMessageRef, 'attachmentChunks', 'chunk_0');
    const atomicAttachmentBatch = writeBatch(senderDb);
    atomicAttachmentBatch.set(atomicMessageRef, {
      ...message,
      id: atomicMessageId,
      kind: 'media',
    });
    atomicAttachmentBatch.set(atomicChunkRef, { ciphertextBase64: 'Y2lwaGVy' });
    await assertSucceeds(atomicAttachmentBatch.commit());

    const recipientDb = environment
      .authenticatedContext(recipientUid, { email_verified: true })
      .firestore();
    await assertSucceeds(updateDoc(messageRef, { updatedAt: serverTimestamp() }));
    await assertFails(
      updateDoc(
        doc(recipientDb, 'conversations', conversationId, 'messages', messageId),
        { updatedAt: serverTimestamp() }
      )
    );
    await assertSucceeds(
      getDoc(
        doc(
          recipientDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_0'
        )
      )
    );
    await assertSucceeds(
      getDoc(
        doc(
          recipientDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_255'
        )
      )
    );

    const outsiderDb = environment
      .authenticatedContext(outsiderUid, { email_verified: true })
      .firestore();
    await assertFails(
      getDoc(
        doc(
          outsiderDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_0'
        )
      )
    );
    await assertFails(
      setDoc(
        doc(
          recipientDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_1'
        ),
        { ciphertextBase64: 'Y2lwaGVy' }
      )
    );
    await assertFails(
      setDoc(
        doc(
          senderDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_256'
        ),
        { ciphertextBase64: 'Y2lwaGVy' }
      )
    );
    await assertFails(
      setDoc(
        doc(
          senderDb,
          'conversations',
          conversationId,
          'messages',
          messageId,
          'attachmentChunks',
          'chunk_2'
        ),
        { ciphertextBase64: 'A'.repeat(1_010_001) }
      )
    );
  });
  t.after(() => environment.cleanup());

  const hostUid = 'host_uid_123';
  const peerUid = 'peer_uid_123';
  const hostPublicKeyJwk = await createPublicKeyJwk();
  const peerPublicKeyJwk = await createPublicKeyJwk();
  const verifiedDb = environment
    .authenticatedContext(hostUid, { email_verified: true })
    .firestore();

  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'users', hostUid, 'contacts', peerUid), {
      ownerUid: hostUid,
      contactUid: peerUid,
    });
  });

  const directRoomCode = 'HND-VID-ABC123';
  const directEnvelope = (
    await createLiveKitCallKeyEnvelope(directRoomCode, [
      { uid: hostUid, publicKeyJwk: hostPublicKeyJwk },
      { uid: peerUid, publicKeyJwk: peerPublicKeyJwk },
    ])
  ).envelope;
  await assertSucceeds(
    setDoc(doc(verifiedDb, 'callRooms', directRoomCode), {
      roomCode: directRoomCode,
      mode: 'video',
      status: 'ringing',
      conversationId: 'conversation_123',
      hostUid,
      hostName: 'Host',
      calleeUid: '',
      calleeName: '',
      participantIds: [hostUid, peerUid],
      offerSdp: '',
      offerType: '',
      answerSdp: '',
      answerType: '',
      protectIpViaTurn: false,
      liveKitRoomName: '',
      e2eeKeyEnvelope: directEnvelope,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  const peerDb = environment
    .authenticatedContext(peerUid, { email_verified: true })
    .firestore();
  await assertSucceeds(
    updateDoc(doc(peerDb, 'callRooms', directRoomCode), {
      status: 'connected',
      calleeUid: peerUid,
      calleeName: 'Peer',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(verifiedDb, 'callRooms', directRoomCode), {
      status: 'ended',
      e2eeKeyEnvelope: {
        ...directEnvelope,
        ciphertextBase64: `${directEnvelope.ciphertextBase64}A`,
      },
      updatedAt: serverTimestamp(),
    })
  );

  const groupCallId = 'group_call_123';
  const groupEnvelope = (
    await createLiveKitCallKeyEnvelope(groupCallId, [
      { uid: hostUid, publicKeyJwk: hostPublicKeyJwk },
      { uid: peerUid, publicKeyJwk: peerPublicKeyJwk },
    ])
  ).envelope;
  await assertSucceeds(
    setDoc(doc(verifiedDb, 'groupCallRooms', groupCallId), {
      callId: groupCallId,
      hostUid,
      hostName: 'Host',
      mode: 'video',
      status: 'creating',
      invitedUids: [peerUid],
      acceptedUids: [hostUid],
      declinedUids: [],
      meteredRoomName: '',
      liveKitRoomName: '',
      e2eeKeyEnvelope: groupEnvelope,
      sourceCallRoomCode: '',
      sourcePeerUid: '',
      joinedUids: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(verifiedDb, 'groupCallRooms', groupCallId), {
      status: 'ringing',
      liveKitRoomName: 'lk_room_123',
      e2eeKeyEnvelope: {
        ...groupEnvelope,
        ciphertextBase64: `${groupEnvelope.ciphertextBase64}A`,
      },
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(verifiedDb, 'groupCallRooms', groupCallId), {
      status: 'ringing',
      liveKitRoomName: 'lk_room_123',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(peerDb, 'groupCallRooms', groupCallId), {
      status: 'active',
      acceptedUids: [hostUid, peerUid],
      updatedAt: serverTimestamp(),
    })
  );

  const unverifiedDb = environment
    .authenticatedContext(hostUid, { email_verified: false })
    .firestore();
  await assertFails(
    setDoc(doc(unverifiedDb, 'callRooms', 'HND-VID-XYZ789'), {
      roomCode: 'HND-VID-XYZ789',
      mode: 'video',
      status: 'ringing',
      conversationId: 'conversation_123',
      hostUid,
      hostName: 'Host',
      calleeUid: '',
      calleeName: '',
      participantIds: [hostUid, peerUid],
      offerSdp: '',
      offerType: '',
      answerSdp: '',
      answerType: '',
      protectIpViaTurn: false,
      liveKitRoomName: '',
      e2eeKeyEnvelope: directEnvelope,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('Firestore Rules allow phone-authenticated group calls with the maximum participant count', async (t) => {
  const environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
  t.after(() => environment.cleanup());

  const hostUid = 'phone_host_uid';
  const invitedUids = Array.from({ length: 7 }, (_, index) => `peer_uid_${index}`);
  const recipientKeys = await Promise.all(
    Array.from({ length: 8 }, () => createPublicKeyJwk())
  );
  const hostDb = environment
    .authenticatedContext(hostUid, {
      email: '6281328567263@phone.handrawina.app',
      email_verified: false,
    })
    .firestore();

  await environment.withSecurityRulesDisabled(async (context) => {
    for (const contactUid of invitedUids) {
      await setDoc(doc(context.firestore(), 'users', hostUid, 'contacts', contactUid), {
        ownerUid: hostUid,
        contactUid,
      });
    }
  });

  const callId = 'phone_group_call_max_8';
  const envelope = (
    await createLiveKitCallKeyEnvelope(callId, [
      { uid: hostUid, publicKeyJwk: recipientKeys[0] },
      ...invitedUids.map((uid, index) => ({
        uid,
        publicKeyJwk: recipientKeys[index + 1],
      })),
    ])
  ).envelope;

  await assertSucceeds(
    setDoc(doc(hostDb, 'groupCallRooms', callId), {
      callId,
      hostUid,
      hostName: 'Host',
      mode: 'video',
      status: 'creating',
      invitedUids,
      acceptedUids: [hostUid],
      declinedUids: [],
      meteredRoomName: '',
      liveKitRoomName: '',
      e2eeKeyEnvelope: envelope,
      sourceCallRoomCode: '',
      sourcePeerUid: '',
      joinedUids: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('Firestore Rules allow phone-authenticated direct calls from a direct conversation', async (t) => {
  const environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
  t.after(() => environment.cleanup());

  const hostUid = 'phone_direct_host_uid';
  const peerUid = 'phone_direct_peer_uid';
  const conversationId = `dm_${hostUid}_${peerUid}`;
  const roomCode = 'HND-VID-PHONE123';
  const hostDb = environment
    .authenticatedContext(hostUid, {
      email: '6281328567263@phone.handrawina.app',
      email_verified: false,
    })
    .firestore();
  const [hostPublicKeyJwk, peerPublicKeyJwk] = await Promise.all([
    createPublicKeyJwk(),
    createPublicKeyJwk(),
  ]);
  const envelope = (
    await createLiveKitCallKeyEnvelope(roomCode, [
      { uid: hostUid, publicKeyJwk: hostPublicKeyJwk },
      { uid: peerUid, publicKeyJwk: peerPublicKeyJwk },
    ])
  ).envelope;

  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), 'conversations', conversationId), {
      kind: 'direct',
      participantIds: [hostUid, peerUid],
    });
  });

  await assertSucceeds(
    setDoc(doc(hostDb, 'callRooms', roomCode), {
      roomCode,
      mode: 'audio',
      status: 'ringing',
      conversationId,
      hostUid,
      hostName: 'Phone user',
      calleeUid: '',
      calleeName: '',
      participantIds: [hostUid, peerUid],
      offerSdp: '',
      offerType: '',
      answerSdp: '',
      answerType: '',
      protectIpViaTurn: false,
      liveKitRoomName: '',
      e2eeKeyEnvelope: envelope,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('Firestore Rules allow monotonic delivery and read receipts on legacy messages', async (t) => {
  const environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
  t.after(() => environment.cleanup());

  const senderUid = 'receipt_sender_123';
  const readerUid = 'receipt_reader_123';
  const conversationId = 'receipt_conversation_123';
  const messageId = 'legacy_message_123';
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'conversations', conversationId), {
      id: conversationId,
      kind: 'direct',
      participantIds: [senderUid, readerUid],
    });
    await setDoc(doc(db, 'conversations', conversationId, 'messages', messageId), {
      id: messageId,
      conversationId,
      senderId: senderUid,
      participantIds: [senderUid, readerUid],
      status: 'sent',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const readerDb = environment
    .authenticatedContext(readerUid, { email_verified: true })
    .firestore();
  const messageRef = doc(readerDb, 'conversations', conversationId, 'messages', messageId);
  await assertSucceeds(
    updateDoc(messageRef, { status: 'delivered', updatedAt: serverTimestamp() })
  );
  await assertSucceeds(
    updateDoc(messageRef, { status: 'read', updatedAt: serverTimestamp() })
  );
  await assertSucceeds(
    updateDoc(messageRef, { status: 'read', updatedAt: serverTimestamp() })
  );
  await assertFails(
    updateDoc(messageRef, { status: 'delivered', updatedAt: serverTimestamp() })
  );
});

test('Firestore Rules allow the sender to upload and finalize an encrypted media attachment', async (t) => {
  const environment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
  t.after(() => environment.cleanup());

  const senderUid = 'voice_sender_123';
  const conversationId = 'voice_conversation_123';
  const messageId = 'media_message_123';
  const senderDb = environment.authenticatedContext(senderUid, {
    email: '6281328567263@phone.handrawina.app',
    email_verified: false,
  }).firestore();

  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'conversations', conversationId), {
      id: conversationId,
      kind: 'direct',
      name: 'Voice peer',
      handle: 'voice-peer',
      initials: 'VP',
      creatorUid: senderUid,
      participantIds: [senderUid, 'voice_peer_123'],
      userAUid: senderUid,
      userAName: 'Voice sender',
      userAInitials: 'VS',
      userAFingerprint: '0123456789abcdef',
      userAPublicKeyX: '',
      userAPublicKeyY: '',
      userBUid: 'voice_peer_123',
      userBName: 'Voice peer',
      userBInitials: 'VP',
      userBFingerprint: 'fedcba9876543210',
      userBPublicKeyX: '',
      userBPublicKeyY: '',
      senderKeyEpoch: 1,
      lastMessageText: '',
      lastMessageSenderUid: '',
      lastActiveText: '',
      typingUid: '',
      typingName: '',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const messageRef = doc(senderDb, 'conversations', conversationId, 'messages', messageId);
  const missingMessage = await assertSucceeds(getDoc(messageRef));
  assert.equal(missingMessage.exists(), false);
  const outsiderDb = environment.authenticatedContext('voice_outsider_123', {
    email_verified: true,
  }).firestore();
  await assertFails(getDoc(
    doc(outsiderDb, 'conversations', conversationId, 'messages', messageId)
  ));
  const initialAttachmentBatch = writeBatch(senderDb);
  initialAttachmentBatch.set(messageRef, {
    id: messageId,
    conversationId,
    senderId: senderUid,
    senderName: 'Voice sender',
    senderDeviceId: 'dev_primary_web',
    participantIds: [senderUid, 'voice_peer_123'],
    kind: 'media',
    plaintext: '',
    encryptionVersion: 2,
    keyEnvelopes: [
      { recipientUid: senderUid, ciphertextBase64: 'YQ==' },
      { recipientUid: 'voice_peer_123', ciphertextBase64: 'YQ==' },
    ],
    cipherAlgorithm: 'AES-256-GCM',
    cipherProtocol: 'ECDH-ES+A256GCM',
    cipherIvBase64: 'AAAAAAAAAAAAAAAA',
    ciphertextBase64: 'YQ==',
    cipherAad: `${conversationId}:message:${messageId}:sender:${senderUid}:v2`,
    ratchetStep: 1,
    encryptionMode: 'ecdh-p256',
    voiceDurationSec: 0,
    mediaLabel: 'photo.jpg',
    mediaSizeKb: 1,
    timestampLabel: '12:00',
    clientTimestampMs: Date.now(),
    attachmentUploadState: 'uploading',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    status: 'sent',
  });
  initialAttachmentBatch.update(doc(senderDb, 'conversations', conversationId), {
    lastMessageText: 'Pesan terenkripsi',
    lastMessageSenderUid: senderUid,
    lastActiveText: '12:00',
    updatedAt: serverTimestamp(),
  });
  await assertSucceeds(initialAttachmentBatch.commit());
  await assertSucceeds(setDoc(
    doc(senderDb, 'conversations', conversationId, 'messages', messageId, 'attachmentChunks', 'chunk_000'),
    { ciphertextBase64: 'Y2lwaGVydGV4dA==' }
  ));
  await assertSucceeds(
    updateDoc(doc(senderDb, 'conversations', conversationId, 'messages', messageId), {
      attachmentUploadState: 'ready',
      updatedAt: serverTimestamp(),
    })
  );

  const failedMessageId = 'failed_media_message_123';
  const failedMessageRef = doc(senderDb, 'conversations', conversationId, 'messages', failedMessageId);
  await assertSucceeds(setDoc(failedMessageRef, {
    id: failedMessageId,
    conversationId,
    senderId: senderUid,
    senderName: 'Voice sender',
    senderDeviceId: 'dev_primary_web',
    participantIds: [senderUid, 'voice_peer_123'],
    kind: 'media',
    plaintext: '',
    encryptionVersion: 2,
    keyEnvelopes: [
      { recipientUid: senderUid, ciphertextBase64: 'YQ==' },
      { recipientUid: 'voice_peer_123', ciphertextBase64: 'YQ==' },
    ],
    cipherAlgorithm: 'AES-256-GCM',
    cipherProtocol: 'ECDH-ES+A256GCM',
    cipherIvBase64: 'AAAAAAAAAAAAAAAA',
    ciphertextBase64: 'YQ==',
    cipherAad: `${conversationId}:message:${failedMessageId}:sender:${senderUid}:v2`,
    ratchetStep: 1,
    encryptionMode: 'ecdh-p256',
    voiceDurationSec: 0,
    mediaLabel: 'photo.jpg',
    mediaSizeKb: 1,
    timestampLabel: '12:00',
    clientTimestampMs: Date.now(),
    attachmentUploadState: 'uploading',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    status: 'sent',
  }));
  await assertSucceeds(setDoc(
    doc(senderDb, 'conversations', conversationId, 'messages', failedMessageId, 'attachmentChunks', 'chunk_000'),
    { ciphertextBase64: 'Y2lwaGVydGV4dA==' }
  ));
  await assertSucceeds(updateDoc(failedMessageRef, {
    attachmentUploadState: 'failed',
    updatedAt: serverTimestamp(),
  }));
  await assertSucceeds(updateDoc(failedMessageRef, {
    attachmentUploadState: 'uploading',
    ciphertextBase64: 'cmV0cnktY2lwaGVydGV4dA==',
    cipherIvBase64: 'BBBBBBBBBBBBBBBB',
    cipherAad: `${conversationId}:message:${failedMessageId}:sender:${senderUid}:v2`,
    updatedAt: serverTimestamp(),
  }));
  const chunksRef = collection(failedMessageRef, 'attachmentChunks');
  const retryChunks = await assertSucceeds(getDocs(chunksRef));
  assert.equal(retryChunks.size, 1);
  await assertSucceeds(deleteDoc(doc(chunksRef, 'chunk_000')));
});
