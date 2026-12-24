import express from 'express';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { getFirebaseAdminApp, getFirebaseAdminFirestore } from './webPushAdmin.ts';

interface VerifiedCaller {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  phoneNumber?: string;
  deviceId?: string;
}

interface DirectCallRoomRequest {
  roomCode: string;
  conversationId: string;
  peerUid: string;
  hostName: string;
  mode: 'audio' | 'video';
  e2eeKeyEnvelope: unknown;
}

interface DirectCallRoomApiDependencies {
  verifyToken?: (token: string) => Promise<VerifiedCaller>;
  createCallRoom?: (caller: VerifiedCaller, request: DirectCallRoomRequest) => Promise<void>;
}

class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === expected.length && actual.every((key) => expected.includes(key));
}

function isValidWrappedKey(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !hasExactKeys(value, [
    'recipientUid', 'ephemeralPublicKeyJwk', 'ivBase64', 'ciphertextBase64',
  ])) return false;
  const jwk = value.ephemeralPublicKeyJwk;
  if (!isRecord(jwk) || !hasExactKeys(jwk, ['kty', 'crv', 'x', 'y', 'ext', 'key_ops'])) {
    return false;
  }
  return isValidId(value.recipientUid)
    && jwk.kty === 'EC'
    && jwk.crv === 'P-256'
    && typeof jwk.x === 'string' && jwk.x.length > 0 && jwk.x.length <= 64
    && typeof jwk.y === 'string' && jwk.y.length > 0 && jwk.y.length <= 64
    && typeof value.ivBase64 === 'string' && value.ivBase64.length > 0 && value.ivBase64.length <= 32
    && typeof value.ciphertextBase64 === 'string'
    && value.ciphertextBase64.length > 0 && value.ciphertextBase64.length <= 256;
}

function isValidCallKeyEnvelope(value: unknown, roomCode: string, callerUid: string, peerUid: string): boolean {
  if (!isRecord(value) || !hasExactKeys(value, [
    'encryptionVersion', 'cipherAlgorithm', 'cipherProtocol', 'cipherIvBase64',
    'ciphertextBase64', 'cipherAad', 'keyEnvelopes',
  ])) return false;
  const envelopes = value.keyEnvelopes;
  if (
    value.encryptionVersion !== 2 ||
    value.cipherAlgorithm !== 'AES-256-GCM' ||
    value.cipherProtocol !== 'ECDH-ES+A256GCM' ||
    typeof value.cipherIvBase64 !== 'string' || value.cipherIvBase64.length < 1 || value.cipherIvBase64.length > 32 ||
    typeof value.ciphertextBase64 !== 'string' || value.ciphertextBase64.length < 1 || value.ciphertextBase64.length > 256 ||
    value.cipherAad !== `handrawina:livekit:call:${roomCode}:key:v1` ||
    !Array.isArray(envelopes) || envelopes.length !== 2 || !envelopes.every(isValidWrappedKey)
  ) return false;
  const recipients = envelopes.map((item) => item.recipientUid);
  return recipients.length === 2 && recipients.includes(callerUid) && recipients.includes(peerUid);
}

function parseRequest(body: unknown): DirectCallRoomRequest {
  if (!isRecord(body)) throw new ApiError(400, 'Data panggilan tidak valid.');
  const { roomCode, conversationId, peerUid, hostName, mode, e2eeKeyEnvelope } = body;
  if (
    !isValidId(roomCode) || roomCode.length > 32 ||
    !isValidId(conversationId) ||
    !isValidId(peerUid) ||
    typeof hostName !== 'string' || hostName.trim().length < 1 || hostName.trim().length > 80 ||
    (mode !== 'audio' && mode !== 'video')
  ) throw new ApiError(400, 'Identitas atau mode panggilan tidak valid.');
  return { roomCode, conversationId, peerUid, hostName: hostName.trim(), mode, e2eeKeyEnvelope };
}

async function verifyFirebaseCaller(token: string): Promise<VerifiedCaller> {
  const decoded = await getAuth(getFirebaseAdminApp()).verifyIdToken(token, true);
  return {
    uid: decoded.uid,
    ...(typeof decoded.email === 'string' ? { email: decoded.email } : {}),
    ...(typeof decoded.email_verified === 'boolean' ? { emailVerified: decoded.email_verified } : {}),
    ...(typeof decoded.phone_number === 'string' ? { phoneNumber: decoded.phone_number } : {}),
    ...(typeof decoded.handrawinaDeviceId === 'string' ? { deviceId: decoded.handrawinaDeviceId } : {}),
  };
}

async function createVerifiedCallRoom(caller: VerifiedCaller, request: DirectCallRoomRequest): Promise<void> {
  const phoneIdentity = /^[0-9]{8,15}@phone\.handrawina\.app$/.test(caller.email ?? '');
  const verifiedIdentity = caller.emailVerified === true || phoneIdentity || (caller.phoneNumber?.length ?? 0) >= 8;
  if (!isValidId(caller.uid) || !verifiedIdentity) {
    throw new ApiError(403, 'Akun belum memenuhi verifikasi yang diwajibkan untuk panggilan.');
  }
  if (caller.uid === request.peerUid) throw new ApiError(400, 'Akun tidak dapat menelepon dirinya sendiri.');

  const firestore = getFirebaseAdminFirestore();
  if (caller.deviceId !== undefined) {
    if (!/^dev_[a-zA-Z0-9_-]{8,64}$/.test(caller.deviceId)) {
      throw new ApiError(403, 'Perangkat tertaut tidak valid. Masuk ulang pada perangkat ini.');
    }
    const device = await firestore.collection('users').doc(caller.uid).collection('devices').doc(caller.deviceId).get();
    if (!device.exists || device.data()?.ownerUid !== caller.uid || device.data()?.deviceId !== caller.deviceId) {
      throw new ApiError(403, 'Perangkat ini tidak lagi tertaut ke akun. Tautkan ulang lalu coba lagi.');
    }
  }

  const [conversationSnapshot, callerBlock, peerBlock] = await Promise.all([
    firestore.collection('conversations').doc(request.conversationId).get(),
    firestore.collection('users').doc(caller.uid).collection('blockedUsers').doc(request.peerUid).get(),
    firestore.collection('users').doc(request.peerUid).collection('blockedUsers').doc(caller.uid).get(),
  ]);
  const conversation = conversationSnapshot.data();
  const participants = conversation?.participantIds;
  if (
    !conversationSnapshot.exists || conversation?.kind !== 'direct' ||
    !Array.isArray(participants) || participants.length !== 2 ||
    !participants.includes(caller.uid) || !participants.includes(request.peerUid)
  ) throw new ApiError(403, 'Peserta percakapan tidak cocok dengan panggilan ini.');
  if (callerBlock.exists || peerBlock.exists) {
    throw new ApiError(403, 'Panggilan ditolak karena salah satu akun memblokir kontak ini.');
  }

  const callRoomRef = firestore.collection('callRooms').doc(request.roomCode);
  try {
    await callRoomRef.create({
      roomCode: request.roomCode,
      mode: request.mode,
      status: 'ringing',
      conversationId: request.conversationId,
      hostUid: caller.uid,
      hostName: request.hostName,
      calleeUid: '',
      calleeName: '',
      participantIds: [caller.uid, request.peerUid],
      offerSdp: '',
      offerType: '',
      answerSdp: '',
      answerType: '',
      protectIpViaTurn: false,
      liveKitRoomName: '',
      e2eeKeyEnvelope: request.e2eeKeyEnvelope,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 6) {
      throw new ApiError(409, 'Kode ruang panggilan sudah dipakai. Mulai ulang panggilan.');
    }
    throw error;
  }
}

export function createDirectCallRoomApi(dependencies: DirectCallRoomApiDependencies = {}): express.Router {
  const router = express.Router();
  const verifyToken = dependencies.verifyToken ?? verifyFirebaseCaller;
  const createCallRoom = dependencies.createCallRoom ?? createVerifiedCallRoom;

  router.post('/api/livekit/direct-call/rooms', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
    if (!match) {
      res.status(401).json({ error: 'Sesi Firebase diperlukan.' });
      return;
    }
    try {
      const caller = await verifyToken(match[1]);
      const request = parseRequest(req.body);
      if (request.peerUid === caller.uid) throw new ApiError(400, 'Akun tidak dapat menelepon dirinya sendiri.');
      if (!isValidCallKeyEnvelope(request.e2eeKeyEnvelope, request.roomCode, caller.uid, request.peerUid)) {
        throw new ApiError(400, 'Envelope E2EE panggilan tidak valid.');
      }
      await createCallRoom(caller, request);
      res.status(201).json({ ok: true });
    } catch (error) {
      if (error instanceof ApiError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (['auth/id-token-expired', 'auth/id-token-revoked', 'auth/invalid-id-token'].includes(code)) {
        res.status(401).json({ error: 'Sesi Firebase tidak valid atau sudah kedaluwarsa.' });
        return;
      }
      console.error('Direct call room creation failed:', error);
      res.status(503).json({ error: 'Server gagal menyiapkan ruang panggilan.' });
    }
  });
  return router;
}
