import { createHmac } from 'node:crypto';
import express from 'express';
import { AccessToken } from 'livekit-server-sdk';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { verifyFirebaseIdToken } from './firebaseIdToken.ts';

type CallType = 'direct' | 'group';

interface LiveKitCallApiDependencies {
  verifyIdToken?: (idToken: string) => Promise<{ uid: string; name?: string }>;
  fetch?: typeof fetch;
}

interface FirestoreValue {
  stringValue?: string;
  integerValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
}

interface FirestoreDocument {
  fields?: Record<string, FirestoreValue>;
}

class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

const INVALID_TOKEN_CODES = new Set([
  'auth/argument-error',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/tenant-id-mismatch',
]);

function getString(document: FirestoreDocument, field: string): string {
  return document.fields?.[field]?.stringValue ?? '';
}

function getStringList(document: FirestoreDocument, field: string): string[] {
  const values = document.fields?.[field]?.arrayValue?.values ?? [];
  return values.flatMap((value) =>
    typeof value.stringValue === 'string' ? [value.stringValue] : []
  );
}

function hasValidCallKeyEnvelope(
  document: FirestoreDocument,
  callId: string,
  recipientUid: string
): boolean {
  const envelope = document.fields?.e2eeKeyEnvelope?.mapValue?.fields;
  const allowedFields = [
    'encryptionVersion',
    'cipherAlgorithm',
    'cipherProtocol',
    'cipherIvBase64',
    'ciphertextBase64',
    'cipherAad',
    'keyEnvelopes',
  ];
  if (
    !envelope ||
    Object.keys(envelope).length !== allowedFields.length ||
    Object.keys(envelope).some((field) => !allowedFields.includes(field)) ||
    envelope.encryptionVersion?.integerValue !== '2' ||
    envelope.cipherAlgorithm?.stringValue !== 'AES-256-GCM' ||
    envelope.cipherProtocol?.stringValue !== 'ECDH-ES+A256GCM' ||
    envelope.cipherAad?.stringValue !== `handrawina:livekit:call:${callId}:key:v1` ||
    !envelope.cipherIvBase64?.stringValue ||
    !envelope.ciphertextBase64?.stringValue
  ) {
    return false;
  }
  const wrappedKeys = envelope.keyEnvelopes?.arrayValue?.values ?? [];
  return (
    wrappedKeys.length > 0 &&
    wrappedKeys.length <= 8 &&
    wrappedKeys.some((wrapped) => {
      const fields = wrapped.mapValue?.fields;
      const publicKeyFields = fields?.ephemeralPublicKeyJwk?.mapValue?.fields;
      return (
        fields?.recipientUid?.stringValue === recipientUid &&
        typeof fields.ivBase64?.stringValue === 'string' &&
        typeof fields.ciphertextBase64?.stringValue === 'string' &&
        publicKeyFields?.kty?.stringValue === 'EC' &&
        publicKeyFields.crv?.stringValue === 'P-256' &&
        typeof publicKeyFields.x?.stringValue === 'string' &&
        typeof publicKeyFields.y?.stringValue === 'string'
      );
    })
  );
}

async function readFirestoreCall(
  fetchImpl: typeof fetch,
  callType: CallType,
  callId: string,
  idToken: string
): Promise<FirestoreDocument> {
  const collection = callType === 'group' ? 'groupCallRooms' : 'callRooms';
  const projectId = encodeURIComponent(firebaseConfig.projectId);
  const databaseId = encodeURIComponent(firebaseConfig.firestoreDatabaseId);
  const documentId = encodeURIComponent(callId);
  const response = await fetchImpl(
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/${collection}/${documentId}`,
    { headers: { Authorization: `Bearer ${idToken}` } }
  );
  if (response.status === 404) throw new ApiError(404, 'Panggilan tidak ditemukan.');
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(403, 'Akun ini tidak memiliki akses ke panggilan.');
  }
  if (!response.ok) throw new ApiError(503, 'Tidak dapat memeriksa izin panggilan.');
  const document: unknown = await response.json();
  if (!document || typeof document !== 'object') {
    throw new ApiError(503, 'Data panggilan tidak valid.');
  }
  return document as FirestoreDocument;
}

export function createLiveKitRoomName(callType: CallType, callId: string, secret: string): string {
  const digest = createHmac('sha256', secret)
    .update(`${callType}:${callId}`)
    .digest('hex')
    .slice(0, 24);
  return `hnd-${callType}-${digest}`;
}

export function createLiveKitCallApi(
  dependencies: LiveKitCallApiDependencies = {}
): express.Router {
  const router = express.Router();
  const fetchImpl = dependencies.fetch ?? fetch;
  const verifyIdToken =
    dependencies.verifyIdToken ??
    ((idToken: string) => verifyFirebaseIdToken(idToken, firebaseConfig.apiKey, fetchImpl));

  router.post('/api/livekit/token', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const url = process.env.LIVEKIT_URL?.trim() ?? '';
    const apiKey = process.env.LIVEKIT_API_KEY?.trim() ?? '';
    const apiSecret = process.env.LIVEKIT_API_SECRET?.trim() ?? '';
    if (!url || !apiKey || !apiSecret) {
      res.status(503).json({ error: 'Konfigurasi LiveKit belum tersedia di server.' });
      return;
    }

    const authorization = req.header('authorization') ?? '';
    const tokenMatch = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!tokenMatch) {
      res.status(401).json({ error: 'Sesi Firebase diperlukan.' });
      return;
    }

    const callType = req.body?.callType as CallType;
    const callId = typeof req.body?.callId === 'string' ? req.body.callId : '';
    if (!['direct', 'group'].includes(callType) || !/^[a-zA-Z0-9_-]{1,128}$/.test(callId)) {
      res.status(400).json({ error: 'Identitas panggilan tidak valid.' });
      return;
    }

    try {
      const user = await verifyIdToken(tokenMatch[1]);
      const call = await readFirestoreCall(fetchImpl, callType, callId, tokenMatch[1]);
      if (!hasValidCallKeyEnvelope(call, callId, user.uid)) {
        throw new ApiError(403, 'Kunci E2EE panggilan tidak tersedia untuk akun ini.');
      }
      const roomName = createLiveKitRoomName(callType, callId, apiSecret);
      const status = getString(call, 'status');
      const canJoin =
        callType === 'direct'
          ? getString(call, 'roomCode') === callId &&
            getStringList(call, 'participantIds').includes(user.uid) &&
            (status === 'connected' ||
              (status === 'ringing' && getString(call, 'hostUid') === user.uid))
          : getString(call, 'callId') === callId &&
            ['creating', 'ringing', 'active'].includes(status) &&
            getStringList(call, 'acceptedUids').includes(user.uid) &&
            (status !== 'creating' || getString(call, 'hostUid') === user.uid);
      if (!canJoin) throw new ApiError(403, 'Akun ini belum diizinkan bergabung ke panggilan.');

      const displayName =
        typeof req.body?.displayName === 'string' && req.body.displayName.trim()
          ? req.body.displayName.trim().slice(0, 80)
          : (user.name || 'Pengguna').slice(0, 80);
      const accessToken = new AccessToken(apiKey, apiSecret, {
        identity: user.uid,
        name: displayName,
        ttl: 60 * 60,
      });
      accessToken.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
      });
      res.json({ url, roomName, token: await accessToken.toJwt(), displayName });
    } catch (error) {
      if (error instanceof ApiError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (INVALID_TOKEN_CODES.has(code)) {
        res.status(401).json({ error: 'Sesi Firebase tidak valid atau sudah kedaluwarsa.' });
        return;
      }
      console.error('LiveKit token issuance failed:', error);
      res.status(503).json({ error: 'Token panggilan LiveKit gagal dibuat.' });
    }
  });

  return router;
}
