import type { User } from 'firebase/auth';
import {
  ExternalE2EEKeyProvider,
  Room,
} from 'livekit-client';

export type LiveKitCallType = 'direct' | 'group';

export interface LiveKitAccessToken {
  url: string;
  roomName: string;
  token: string;
  displayName: string;
}

export async function requestLiveKitAccessToken(params: {
  user: User;
  callType: LiveKitCallType;
  callId: string;
  displayName: string;
}): Promise<LiveKitAccessToken> {
  const response = await fetch('/api/livekit/token', {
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
