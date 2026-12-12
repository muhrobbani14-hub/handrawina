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
import { RoomEvent, Track, type RemoteTrack, type Room } from 'livekit-client';
import { db, refreshVerifiedCallIdentity } from '../firebase';
import {
  createLiveKitCallKeyEnvelope,
  decryptLiveKitCallKeyEnvelope,
  isLiveKitCallKeyEnvelope,
} from '../crypto/liveKitCallKey';
import type { SavedContactRecord } from '../utils/phoneAuthAndContacts';
import { loadVerifiedCallPublicKey } from './liveKitCallIdentity';
import { loadOrCreateUserIdentityKey, type PersistentIdentityKey } from './handrawinaFirestore';
import {
  createE2EELiveKitRoom,
  enableLiveKitE2EE,
  requestLiveKitAccessToken,
} from './liveKitCallClient';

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
  onVideoUpgradeState?: (
    status: 'none' | 'requested' | 'accepted' | 'declined',
    requestedByUid: string
  ) => void;
  onRemoteStream: (stream: MediaStream | null) => void;
  onRemoteAudioTrack: (track: RemoteTrack | null) => void;
  onAudioPlaybackStatus: (canPlay: boolean) => void;
  onPeerConnected: (peerName: string, peerUid: string) => void;
  onCallEndedRemotely: () => void;
  onE2eeFailure: (message: string) => void;
}

export interface LiveKitDirectCallConnection {
  room: Room;
  unsubscribe: Unsubscribe;
}

function getErrorCode(error: unknown): string | null {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return null;
}

function getErrorName(error: unknown): string | null {
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    typeof error.name === 'string'
  ) {
    return error.name;
  }
  return null;
}

function getErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}

async function validateOutgoingConversation(params: LiveKitDirectCallParams): Promise<void> {
  if (!params.conversationId || params.conversationId.includes('/')) {
    throw new Error('ID percakapan tidak valid untuk memulai panggilan.');
  }

  const conversationSnapshot = await getDoc(doc(db, 'conversations', params.conversationId));
  if (!conversationSnapshot.exists()) {
    throw new Error('Percakapan belum tersinkron ke server. Muat ulang obrolan lalu coba lagi.');
  }

  const conversation = conversationSnapshot.data();
  const participantIds = conversation.participantIds;
  if (
    conversation.kind !== 'direct' ||
    !Array.isArray(participantIds) ||
    participantIds.length !== 2 ||
    !participantIds.includes(params.user.uid) ||
    !participantIds.includes(params.peerUid)
  ) {
    throw new Error('Daftar peserta percakapan tidak cocok dengan kontak yang akan dipanggil.');
  }
}

export async function connectLiveKitDirectCall(
  params: LiveKitDirectCallParams
): Promise<LiveKitDirectCallConnection> {
  if (params.direction === 'outgoing' && params.peerUid === params.user.uid) {
    throw new Error('Akun tidak dapat menelepon dirinya sendiri.');
  }
  const displayName =
    params.displayName.trim() || params.user.displayName?.trim() || 'Pengguna Handrawina';
  const callRef = doc(db, 'callRooms', params.roomCode);
  let mediaKey: string;
  let room: Room | null = null;
  let unsubscribe: Unsubscribe = () => {};
  let failureStage = 'validate_call';

  try {
    failureStage = 'refresh_auth_claims';
    await refreshVerifiedCallIdentity(params.user);
    if (params.direction === 'outgoing') {
      failureStage = 'validate_conversation_membership';
      await validateOutgoingConversation(params);
      failureStage = 'load_identity';
      const identity =
        params.identityKey ?? (await loadOrCreateUserIdentityKey(params.user.uid));
      failureStage = 'load_peer_public_key';
      const peerPublicKey = await loadVerifiedCallPublicKey(params.peerUid, params.contacts);
      failureStage = 'create_call_key_envelope';
      const { envelope, key } = await createLiveKitCallKeyEnvelope(params.roomCode, [
        { uid: params.user.uid, publicKeyJwk: identity.publicKeyJwk },
        { uid: params.peerUid, publicKeyJwk: peerPublicKey },
      ]);
      mediaKey = key;
      failureStage = 'create_call_room';
      await setDoc(callRef, {
        roomCode: params.roomCode,
        mode: params.mode,
        status: 'ringing',
        conversationId: params.conversationId,
        hostUid: params.user.uid,
        hostName: displayName,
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
        videoUpgradeStatus: 'none',
        videoUpgradeRequestedByUid: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      params.onCallRoomReady();
    } else {
      failureStage = 'read_call_room';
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
      params.onCallRoomReady();
      if (!isLiveKitCallKeyEnvelope(call.e2eeKeyEnvelope)) {
        throw new Error('Panggilan ini tidak memiliki kunci E2EE yang valid.');
      }
      failureStage = 'load_identity';
      const identity =
        params.identityKey ?? (await loadOrCreateUserIdentityKey(params.user.uid));
      failureStage = 'decrypt_call_key_envelope';
      mediaKey = await decryptLiveKitCallKeyEnvelope({
        callId: params.roomCode,
        envelope: call.e2eeKeyEnvelope,
        recipientUid: params.user.uid,
        identityPrivateKey: identity.keyPair.privateKey,
      });
      failureStage = 'accept_call_room';
      await updateDoc(callRef, {
        status: 'connected',
        calleeUid: params.user.uid,
        calleeName: displayName,
        answerSdp: '',
        answerType: '',
        updatedAt: serverTimestamp(),
      });
    }

    failureStage = 'request_livekit_token';
    const access = await requestLiveKitAccessToken({
      user: params.user,
      callType: 'direct',
      callId: params.roomCode,
      displayName,
    });
    failureStage = 'create_e2ee_room';
    room = await createE2EELiveKitRoom(mediaKey);
    let remoteStream: MediaStream | null = null;
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) {
        params.onRemoteAudioTrack(track);
        return;
      }
      const tracks = remoteStream?.getTracks() ?? [];
      if (!tracks.some((existing) => existing.id === track.mediaStreamTrack.id)) {
        remoteStream = new MediaStream([...tracks, track.mediaStreamTrack]);
        params.onRemoteStream(remoteStream);
      }
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) {
        params.onRemoteAudioTrack(null);
        return;
      }
      const tracks = remoteStream
        ?.getTracks()
        .filter((item) => item.id !== track.mediaStreamTrack.id) ?? [];
      remoteStream = tracks.length ? new MediaStream(tracks) : null;
      params.onRemoteStream(remoteStream);
    });
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      params.onAudioPlaybackStatus(room?.canPlaybackAudio ?? false);
    });
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      params.onPeerConnected(participant.name || 'Peserta', participant.identity);
    });
    room.on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
      if (!encrypted && participant && participant.identity !== room?.localParticipant.identity) {
        params.onE2eeFailure(`${participant.name || 'Peserta'} belum mengaktifkan E2EE.`);
      }
    });
    room.on(RoomEvent.EncryptionError, (error) => {
      params.onE2eeFailure(`Enkripsi media gagal: ${error.message}`);
    });
    unsubscribe = onSnapshot(
      callRef,
      (snapshot) => {
        if (!snapshot.exists()) return;
        const callData = snapshot.data();
        const upgradeStatus = callData.videoUpgradeStatus;
        params.onVideoUpgradeState?.(
          upgradeStatus === 'requested' ||
            upgradeStatus === 'accepted' ||
            upgradeStatus === 'declined'
            ? upgradeStatus
            : 'none',
          typeof callData.videoUpgradeRequestedByUid === 'string'
            ? callData.videoUpgradeRequestedByUid
            : ''
        );
        if (callData.status === 'ended') {
          params.onCallEndedRemotely();
        }
      },
      (error) => {
        console.error(
          `LiveKit direct call failed: stage=listen_call_room; code=${getErrorCode(error) ?? 'unknown'}; message=${getErrorMessage(error) ?? 'unknown'}`
        );
        params.onE2eeFailure(`Gagal memantau status panggilan: ${error.message}`);
      }
    );

    failureStage = 'connect_livekit_room';
    await room.connect(access.url, access.token);
    failureStage = 'enable_e2ee';
    await enableLiveKitE2EE(room);
    failureStage = 'publish_microphone';
    for (const track of params.localStream.getAudioTracks()) {
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
    }
    failureStage = 'publish_camera';
    for (const track of params.localStream.getVideoTracks()) {
      await room.localParticipant.publishTrack(track, { source: Track.Source.Camera });
    }
    return { room, unsubscribe };
  } catch (error) {
    console.error(
      `LiveKit direct call failed: stage=${failureStage}; code=${getErrorCode(error) ?? 'unknown'}; name=${getErrorName(error) ?? 'unknown'}; message=${getErrorMessage(error) ?? 'unknown'}`
    );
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
    if (cleanupMessage) {
      const primaryMessage =
        error instanceof Error ? error.message : 'Gagal memulai panggilan LiveKit E2EE.';
      throw new Error(`${primaryMessage} ${cleanupMessage}`);
    }
    if (failureStage === 'create_call_room' && getErrorCode(error) === 'permission-denied') {
      throw new Error(
        'Panggilan ditolak oleh aturan keamanan. Pastikan kamu dan kontak tidak saling memblokir, lalu muat ulang aplikasi dan coba lagi.'
      );
    }
    throw error;
  }
}
