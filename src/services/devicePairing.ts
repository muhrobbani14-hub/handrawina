import type { User } from 'firebase/auth';
import type { PersistentIdentityKey } from './handrawinaFirestore';
import { encryptDevicePairingPayload } from '../crypto/devicePairing';
import { apiUrl } from './apiUrl';

interface PairingRequestDetails {
  code: string;
  deviceName: string;
  platform: string;
  publicKeyJwk: JsonWebKey;
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Server pairing mengirim respons yang tidak dapat dibaca.');
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : 'Permintaan pairing perangkat gagal.';
    throw new Error(message);
  }
  return payload as T;
}

export async function approveDevicePairing(params: {
  code: string;
  user: User;
  identityKey: PersistentIdentityKey;
  deviceLabel?: string;
}): Promise<{ ok: boolean; message: string }> {
  const details = await readJsonResponse<PairingRequestDetails>(
    await fetch(apiUrl(`/api/device-pairing/details/${encodeURIComponent(params.code)}`), {
      cache: 'no-store',
    })
  );
  const displayDeviceName = params.deviceLabel?.trim() || details.deviceName;
  const approved = window.confirm(
    `Tautkan perangkat ${displayDeviceName} (${details.platform}) ke akun Handrawina ini? Perangkat tersebut akan memakai identitas E2EE akun yang sama.`
  );
  if (!approved) return { ok: false, message: 'Pairing dibatalkan.' };

  const idToken = await params.user.getIdToken();
  const authorization = await readJsonResponse<{
    customToken: string;
    deviceId: string;
    deviceName: string;
    uid: string;
  }>(
    await fetch(apiUrl('/api/device-pairing/authorize'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: params.code }),
    })
  );
  if (authorization.uid !== params.user.uid) throw new Error('Akun pairing tidak cocok.');

  const privateJwk = await crypto.subtle.exportKey('jwk', params.identityKey.keyPair.privateKey);
  const envelope = await encryptDevicePairingPayload(details.publicKeyJwk, params.code, {
    uid: params.user.uid,
    customToken: authorization.customToken,
    privateJwk,
    publicJwk: params.identityKey.publicKeyJwk,
    fingerprintHex: params.identityKey.fingerprintHex,
  });
  await readJsonResponse<{ ok: true }>(
    await fetch(apiUrl('/api/device-pairing/complete'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: params.code, envelope }),
    })
  );
  return { ok: true, message: `Perangkat ${authorization.deviceName} berhasil ditautkan.` };
}
