import type { User } from 'firebase/auth';
import {
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { RoomEvent, Track, type Room } from 'livekit-client';
import { db } from '../firebase';
import {
  createLiveKitCallKeyEnvelope,
  decryptLiveKitCallKeyEnvelope,
  isLiveKitCallKeyEnvelope,
} from '../crypto/liveKitCallKey';
import type { SavedContactRecord } from '../utils/phoneAuthAndContacts';
import { loadOrCreateUserIdentityKey, type PersistentIdentityKey } from './handrawinaFirestore';
import { createE2EELiveKitRoom, requestLiveKitAccessToken } from './liveKitCallClient';

export interface LiveKitDirectCallParams {
  user: User;
  roomCode: string;
  mode: 'audio' | 'video';
  direction: 'outgoing' | 'incoming';
  conversationId: string;
  peerUid: string;
  displayName: string;
  contacts: SavedContactRecord[];
  identityKey: PersistentIdentityKey | null;
  localStream: MediaStream;
  onCallRoomReady: () => void;
  onRemoteStream: (stream: MediaStream | null) => void;
  onPeerConnected: (peerName: string, peerUid: string) => void;
  onCallEndedRemotely: () => void;
  onE2eeFailure: (message: string) => void;
}

export interface LiveKitDirectCallConnection {
  room: Room;
  unsubscribe: Unsubscribe;
}

async function loadPeerPublicKey(
  peerUid: string,
  contacts: SavedContactRecord[]
): Promise<JsonWebKey> {
  const savedContact = contacts.find((contact) => contact.contactUid === peerUid);
  let x = savedContact?.publicKeyJwkX ?? '';
  let y = savedContact?.publicKeyJwkY ?? '';
  if (!x || !y) {
    const snapshot = await getDoc(doc(db, 'publicProfiles', peerUid));
    const profile = snapshot.data();
    x = typeof profile?.publicKeyJwkX === 'string' ? profile.publicKeyJwkX : '';
    y = typeof profile?.publicKeyJwkY === 'string' ? profile.publicKeyJwkY : '';
  }
  if (!x || !y) {
    throw new Error('Kunci publik E2EE kontak belum tersedia; panggilan non-E2EE ditolak.');
  }
  return { kty: 'EC', crv: 'P-256', x, y, ext: true };
}

export async function connectLiveKitDirectCall(
  params: LiveKitDirectCallParams
): Promise<LiveKitDirectCallConnection> {
  if (params.direction === 'outgoing' && params.peerUid === params.user.uid) {
    throw new Error('Akun tidak dapat menelepon dirinya sendiri.');
  }
  const callRef = doc(db, 'callRooms', params.roomCode);
  let mediaKey: string;
  let callRoomCreated = false;
  let room: Room | null = null;
  let unsubscribe: Unsubscribe = () => {};

  try {
    if (params.direction === 'outgoing') {
      const identity =
        params.identityKey ?? (await loadOrCreateUserIdentityKey(params.user.uid));
      const peerPublicKey = await loadPeerPublicKey(params.peerUid, params.contacts);
      const { envelope, key } = await createLiveKitCallKeyEnvelope(params.roomCode, [
        { uid: params.user.uid, publicKeyJwk: identity.publicKeyJwk },
        { uid: params.peerUid, publicKeyJwk: peerPublicKey },
      ]);
      mediaKey = key;
      await setDoc(callRef, {
        roomCode: params.roomCode,
        mode: params.mode,
        status: 'ringing',
        conversationId: params.conversationId,
        hostUid: params.user.uid,
        hostName: params.displayName,
        calleeUid: '',
        calleeName: '',
        participantIds: [params.user.uid, params.peerUid],
        offerSdp: '',
        offerType: '',
        answerSdp: '',
        answerType: '',
        protectIpViaTurn: false,
        liveKitRoomName: '',
        e2eeKeyEnvelope: envelope,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      callRoomCreated = true;
      params.onCallRoomReady();
    } else {
      const snapshot = await getDoc(callRef);
      if (!snapshot.exists()) throw new Error('Ruang panggilan tidak ditemukan.');
      const call = snapshot.data();
      if (
        call.status !== 'ringing' ||
        typeof call.hostUid !== 'string' ||
        call.hostUid === params.user.uid ||
        (params.peerUid && call.hostUid !== params.peerUid) ||
        !Array.isArray(call.participantIds) ||
        !call.participantIds.includes(params.user.uid) ||
        !call.participantIds.includes(call.hostUid)
      ) {
        throw new Error('Panggilan ini tidak mengizinkan akun Anda bergabung.');
      }
      callRoomCreated = true;
      params.onCallRoomReady();
      if (!isLiveKitCallKeyEnvelope(call.e2eeKeyEnvelope)) {
        throw new Error('Panggilan ini tidak memiliki kunci E2EE yang valid.');
      }
      const identity =
        params.identityKey ?? (await loadOrCreateUserIdentityKey(params.user.uid));
      mediaKey = await decryptLiveKitCallKeyEnvelope({
        callId: params.roomCode,
        envelope: call.e2eeKeyEnvelope,
        recipientUid: params.user.uid,
        identityPrivateKey: identity.keyPair.privateKey,
      });
      await updateDoc(callRef, {
        status: 'connected',
        calleeUid: params.user.uid,
        calleeName: params.displayName,
        answerSdp: '',
        answerType: '',
        updatedAt: serverTimestamp(),
      });
    }

    const access = await requestLiveKitAccessToken({
      user: params.user,
      callType: 'direct',
      callId: params.roomCode,
      displayName: params.displayName,
    });
    room = await createE2EELiveKitRoom(mediaKey);
    let remoteStream: MediaStream | null = null;
    room.on(RoomEvent.TrackSubscribed, (track) => {
      const tracks = remoteStream?.getTracks() ?? [];
      if (!tracks.some((existing) => existing.id === track.mediaStreamTrack.id)) {
        remoteStream = new MediaStream([...tracks, track.mediaStreamTrack]);
        params.onRemoteStream(remoteStream);
      }
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      const tracks = remoteStream
        ?.getTracks()
        .filter((item) => item.id !== track.mediaStreamTrack.id) ?? [];
      remoteStream = tracks.length ? new MediaStream(tracks) : null;
      params.onRemoteStream(remoteStream);
    });
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      params.onPeerConnected(participant.name || 'Peserta', participant.identity);
    });
    room.on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
      if (!encrypted && participant) {
        params.onE2eeFailure(`${participant.name || 'Peserta'} belum mengaktifkan E2EE.`);
      }
    });
    room.on(RoomEvent.EncryptionError, (error) => {
      params.onE2eeFailure(`Enkripsi media gagal: ${error.message}`);
    });
    unsubscribe = onSnapshot(
      callRef,
      (snapshot) => {
        if (snapshot.exists() && snapshot.data().status === 'ended') {
          params.onCallEndedRemotely();
        }
      },
      (error) => params.onE2eeFailure(`Gagal memantau status panggilan: ${error.message}`)
    );

    await room.connect(access.url, access.token);
    await room.setE2EEEnabled(true);
    if (!room.isE2EEEnabled) {
      throw new Error('LiveKit tidak mengaktifkan E2EE; panggilan non-E2EE ditolak.');
    }
    for (const track of params.localStream.getAudioTracks()) {
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
    }
    for (const track of params.localStream.getVideoTracks()) {
      await room.localParticipant.publishTrack(track, { source: Track.Source.Camera });
    }
    return { room, unsubscribe };
  } catch (error) {
    unsubscribe();
    let cleanupMessage = '';
    if (room) {
      try {
        await room.disconnect();
      } catch (cleanupError) {
        cleanupMessage =
          cleanupError instanceof Error
            ? cleanupError.message
            : 'Gagal menutup koneksi LiveKit.';
      }
    }
    if (callRoomCreated) {
      try {
        await updateDoc(callRef, { status: 'ended', updatedAt: serverTimestamp() });
      } catch (cleanupError) {
        const firestoreCleanupMessage =
          cleanupError instanceof Error
            ? cleanupError.message
            : 'Gagal mengakhiri ruang panggilan.';
        cleanupMessage = cleanupMessage
          ? `${cleanupMessage} ${firestoreCleanupMessage}`
          : firestoreCleanupMessage;
      }
    }
    if (cleanupMessage) {
      const primaryMessage =
        error instanceof Error ? error.message : 'Gagal memulai panggilan LiveKit E2EE.';
      throw new Error(`${primaryMessage} ${cleanupMessage}`);
    }
    throw error;
  }
}
