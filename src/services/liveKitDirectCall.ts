import { getIdTokenResult, type User } from 'firebase/auth';
import {
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { RoomEvent, Track, type RemoteParticipant, type RemoteTrack, type Room } from 'livekit-client';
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

async function validateOutgoingConversation(params: LiveKitDirectCallParams): Promise<{
  kind: string;
  participantCount: number;
  includesCaller: boolean;
  includesPeer: boolean;
}> {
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
  return {
    kind: conversation.kind,
    participantCount: participantIds.length,
    includesCaller: participantIds.includes(params.user.uid),
    includesPeer: participantIds.includes(params.peerUid),
  };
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
  let authDiagnostics: Record<string, unknown> | null = null;
  let callRoomDiagnostics: Record<string, unknown> | null = null;

  try {
    failureStage = 'refresh_auth_claims';
    await refreshVerifiedCallIdentity(params.user);
    const tokenClaims = (await getIdTokenResult(params.user)).claims;
    const tokenEmail = typeof tokenClaims.email === 'string' ? tokenClaims.email : '';
    const deviceIdClaim =
      typeof tokenClaims.handrawinaDeviceId === 'string'
        ? tokenClaims.handrawinaDeviceId
        : '';
    const deviceIdClaimValid = /^dev_[a-zA-Z0-9_-]{8,64}$/.test(deviceIdClaim);
    let deviceIdDocumentStatus:
      | 'not_present'
      | 'invalid_claim'
      | 'exists'
      | 'missing'
      | 'lookup_denied'
      | 'lookup_error' = !deviceIdClaim ? 'not_present' : 'invalid_claim';
    if (deviceIdClaimValid) {
      try {
        const deviceSnapshot = await getDoc(
          doc(db, 'users', params.user.uid, 'devices', deviceIdClaim)
        );
        deviceIdDocumentStatus = deviceSnapshot.exists() ? 'exists' : 'missing';
      } catch (deviceLookupError) {
        const lookupCode = getErrorCode(deviceLookupError);
        deviceIdDocumentStatus =
          lookupCode === 'permission-denied' ? 'lookup_denied' : 'lookup_error';
      }
    }
    authDiagnostics = {
      uid: params.user.uid,
      emailVerified: tokenClaims.email_verified === true,
      phoneNumberClaimPresent:
        typeof tokenClaims.phone_number === 'string' && tokenClaims.phone_number.length >= 8,
      virtualPhoneEmailClaimMatches: /^[0-9]{8,15}@phone\.handrawina\.app$/.test(tokenEmail),
      deviceIdClaimPresent: Boolean(deviceIdClaim),
      deviceIdClaimValid,
      deviceIdDocumentStatus,
    };
    if (params.direction === 'outgoing') {
      failureStage = 'validate_conversation_membership';
      const conversationMembership = await validateOutgoingConversation(params);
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
      callRoomDiagnostics = {
        roomCode: params.roomCode,
        roomCodeMatchesRulesFormat: /^[a-zA-Z0-9_-]{8,32}$/.test(params.roomCode),
        mode: params.mode,
        conversationId: params.conversationId,
        hostUidMatchesAuthenticatedUid: true,
        hostNameLength: displayName.length,
        participantCount: 2,
        includesPeerUid: params.peerUid !== params.user.uid,
        conversationMembership,
        envelope: {
          fieldNames: Object.keys(envelope),
          encryptionVersion: envelope.encryptionVersion,
          cipherAlgorithm: envelope.cipherAlgorithm,
          cipherProtocol: envelope.cipherProtocol,
          cipherIvBase64Length: envelope.cipherIvBase64.length,
          ciphertextBase64Length: envelope.ciphertextBase64.length,
          cipherAadLength: envelope.cipherAad.length,
          keyEnvelopeCount: envelope.keyEnvelopes.length,
          wrappedKeys: envelope.keyEnvelopes.map((item) => ({
            recipientUidValid: /^[a-zA-Z0-9_-]{1,128}$/.test(item.recipientUid),
            recipientIsCallerOrPeer: [params.user.uid, params.peerUid].includes(item.recipientUid),
            jwkKty: item.ephemeralPublicKeyJwk.kty ?? null,
            jwkCrv: item.ephemeralPublicKeyJwk.crv ?? null,
            jwkFieldNames: Object.keys(item.ephemeralPublicKeyJwk),
            xLength: item.ephemeralPublicKeyJwk.x?.length ?? 0,
            yLength: item.ephemeralPublicKeyJwk.y?.length ?? 0,
            ivBase64Length: item.ivBase64.length,
            ciphertextBase64Length: item.ciphertextBase64.length,
          })),
        },
      };
      failureStage = 'check_call_room_id';
      const existingRoomSnapshot = await getDoc(callRef);
      if (existingRoomSnapshot.exists()) {
        throw new Error('Kode ruang panggilan sudah digunakan. Mulai ulang panggilan untuk membuat kode baru.');
      }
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
    const reportedPeerIdentities = new Set<string>();
    const reportPeerConnected = (participant: RemoteParticipant) => {
      if (
        participant.identity === room?.localParticipant.identity ||
        reportedPeerIdentities.has(participant.identity)
      ) {
        return;
      }
      reportedPeerIdentities.add(participant.identity);
      params.onPeerConnected(participant.name || 'Peserta', participant.identity);
    };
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
      reportPeerConnected(participant);
    });
    room.on(RoomEvent.ParticipantEncryptionStatusChanged, (encrypted, participant) => {
      if (!encrypted && participant && participant.identity !== room?.localParticipant.identity) {
        params.onE2eeFailure(`${participant.name || 'Peserta'} belum mengaktifkan E2EE.`);
      }
    });
    room.on(RoomEvent.EncryptionError, (error) => {
      params.onE2eeFailure(`Enkripsi media gagal: ${error.message}`);
    });
    const unsubscribeCallRoom = onSnapshot(
      callRef,
      (snapshot) => {
        if (!snapshot.exists()) return;
        if (snapshot.data().status === 'ended') {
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
    const unsubscribeVideoUpgrade = onSnapshot(
      doc(db, 'callRooms', params.roomCode, 'videoUpgrade', 'state'),
      (snapshot) => {
        if (!snapshot.exists()) {
          params.onVideoUpgradeState?.('none', '');
          return;
        }
        const state = snapshot.data();
        const status = state.status;
        params.onVideoUpgradeState?.(
          status === 'requested' || status === 'accepted' || status === 'declined'
            ? status
            : 'none',
          typeof state.requesterUid === 'string' ? state.requesterUid : ''
        );
      },
      (error) => {
        console.error('Could not listen to direct call video upgrade state:', error);
      }
    );
    unsubscribe = () => {
      unsubscribeCallRoom();
      unsubscribeVideoUpgrade();
    };

    failureStage = 'connect_livekit_room';
    await room.connect(access.url, access.token);
    for (const participant of room.remoteParticipants.values()) {
      reportPeerConnected(participant);
    }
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
    console.error('LiveKit direct call failed', {
      stage: failureStage,
      code: getErrorCode(error) ?? 'unknown',
      name: getErrorName(error) ?? 'unknown',
      message: getErrorMessage(error) ?? 'unknown',
      ...(failureStage === 'create_call_room'
        ? { authDiagnostics, callRoomDiagnostics }
        : {}),
    });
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
        'Firestore menolak pembuatan ruang panggilan. Periksa detail diagnostik LiveKit di Console untuk melihat validasi akun dan data panggilan.'
      );
    }
    throw error;
  }
}
