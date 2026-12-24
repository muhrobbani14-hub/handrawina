import type { User } from 'firebase/auth';
import {
  ExternalE2EEKeyProvider,
  Room,
  RoomEvent,
} from 'livekit-client';
import { apiUrl } from './apiUrl';
import type { LiveKitCallKeyEnvelope } from '../crypto/liveKitCallKey';

export type LiveKitCallType = 'direct' | 'group';

export interface LiveKitAccessToken {
  url: string;
  roomName: string;
  token: string;
  displayName: string;
}

export async function requestDirectCallRoom(params: {
  user: User;
  roomCode: string;
  conversationId: string;
  peerUid: string;
  hostName: string;
  mode: 'audio' | 'video';
  e2eeKeyEnvelope: LiveKitCallKeyEnvelope;
}): Promise<void> {
  const response = await fetch(apiUrl('/api/livekit/direct-call/rooms'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await params.user.getIdToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      roomCode: params.roomCode,
      conversationId: params.conversationId,
      peerUid: params.peerUid,
      hostName: params.hostName,
      mode: params.mode,
      e2eeKeyEnvelope: params.e2eeKeyEnvelope,
    }),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server panggilan mengirim respons yang tidak dapat dibaca.');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Server panggilan mengirim respons yang tidak valid.');
  }
  const data = payload as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(
      typeof data.error === 'string' ? data.error : 'Server gagal membuat ruang panggilan.'
    );
  }
}

export async function requestLiveKitAccessToken(params: {
  user: User;
  callType: LiveKitCallType;
  callId: string;
  displayName: string;
}): Promise<LiveKitAccessToken> {
  const response = await fetch(apiUrl('/api/livekit/token'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await params.user.getIdToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      callType: params.callType,
      callId: params.callId,
      displayName: params.displayName,
    }),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Server LiveKit mengirim respons yang tidak dapat dibaca.');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Server LiveKit mengirim respons yang tidak valid.');
  }
  const data = payload as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(
      typeof data.error === 'string' ? data.error : 'Permintaan token LiveKit gagal.'
    );
  }
  if (
    typeof data.url !== 'string' ||
    typeof data.roomName !== 'string' ||
    typeof data.token !== 'string' ||
    typeof data.displayName !== 'string'
  ) {
    throw new Error('Server tidak mengembalikan token LiveKit yang diperlukan.');
  }
  return {
    url: data.url,
    roomName: data.roomName,
    token: data.token,
    displayName: data.displayName,
  };
}

export async function createE2EELiveKitRoom(mediaKey: string): Promise<Room> {
  if (!mediaKey) throw new Error('Kunci E2EE media LiveKit tidak tersedia.');
  const keyProvider = new ExternalE2EEKeyProvider({
    keySize: 256,
    ratchetWindowSize: 0,
  });
  await keyProvider.setKey(mediaKey);
  const worker = new Worker(new URL('livekit-client/e2ee-worker', import.meta.url), {
    type: 'module',
  });
  try {
    return new Room({ encryption: { keyProvider, worker } });
  } catch (error) {
    worker.terminate();
    throw error;
  }
}

export async function enableLiveKitE2EE(room: Room): Promise<void> {
  if (room.isE2EEEnabled) return;

  const localIdentity = room.localParticipant.identity;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeoutId);
      room.off(RoomEvent.ParticipantEncryptionStatusChanged, onEncryptionStatusChanged);
      room.off(RoomEvent.EncryptionError, onEncryptionError);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onEncryptionStatusChanged = (enabled: boolean, participant?: { identity: string }) => {
      if (enabled && participant?.identity === localIdentity) finish();
    };
    const onEncryptionError = (error: Error, participant?: { identity: string }) => {
      if (!participant || participant.identity === localIdentity) finish(error);
    };
    const timeoutId = setTimeout(
      () => finish(new Error('LiveKit tidak mengonfirmasi aktivasi E2EE dalam batas waktu.')),
      10_000
    );

    room.on(RoomEvent.ParticipantEncryptionStatusChanged, onEncryptionStatusChanged);
    room.on(RoomEvent.EncryptionError, onEncryptionError);
    void room.setE2EEEnabled(true).catch((error: unknown) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
  });

  if (!room.isE2EEEnabled) {
    throw new Error('LiveKit mengirim status E2EE aktif yang tidak konsisten.');
  }
}
