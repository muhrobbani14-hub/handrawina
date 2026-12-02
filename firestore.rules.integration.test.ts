import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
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
