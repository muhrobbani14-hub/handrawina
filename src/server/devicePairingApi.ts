import { randomBytes } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue } from 'firebase-admin/firestore';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { verifyFirebaseIdToken } from './firebaseIdToken.ts';
import { getFirebaseAdminApp, getFirebaseAdminFirestore } from './webPushAdmin.ts';

const PAIRING_TTL_MS = 2 * 60 * 1000;
const MAX_ACCOUNT_DEVICES = 3;
const DEVICE_CODE_RE = /^HND-LINK-[A-F0-9]{24}$/;
const DEVICE_ID_RE = /^dev_[a-zA-Z0-9_-]{8,64}$/;
const ALLOWED_PLATFORMS = new Set(['iOS', 'Android', 'Web', 'Desktop']);

class DevicePairingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function getCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!DEVICE_CODE_RE.test(code)) throw new DevicePairingError(400, 'Kode pairing tidak valid.');
  return code;
}

function getDeviceId(value: unknown): string {
  const deviceId = typeof value === 'string' ? value : '';
  if (!DEVICE_ID_RE.test(deviceId)) throw new DevicePairingError(400, 'Identitas perangkat tidak valid.');
  return deviceId;
}

function getPublicJwk(value: unknown): JsonWebKey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DevicePairingError(400, 'Kunci sementara laptop tidak valid.');
  }
  const key = value as Record<string, unknown>;
  if (
    key.kty !== 'EC' || key.crv !== 'P-256' ||
    typeof key.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key.x) ||
    typeof key.y !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key.y)
  ) {
    throw new DevicePairingError(400, 'Kunci sementara laptop tidak valid.');
  }
  return { kty: 'EC', crv: 'P-256', x: key.x, y: key.y, ext: true, key_ops: [] };
}

async function authenticatedUid(req: Request): Promise<string> {
  const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
  if (!match) throw new DevicePairingError(401, 'Sesi Handrawina diperlukan.');
  try {
    return (await verifyFirebaseIdToken(match[1], firebaseConfig.apiKey)).uid;
  } catch {
    throw new DevicePairingError(401, 'Sesi Handrawina tidak valid atau sudah kedaluwarsa.');
  }
}

function sendError(res: Response, error: unknown) {
  if (error instanceof DevicePairingError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error('Device pairing API failed:', error);
  res.status(500).json({ error: 'Pairing perangkat gagal diproses oleh server.' });
}

export function createDevicePairingApi() {
  const router = express.Router();

  router.post('/api/device-pairing/create', async (req, res) => {
    try {
      const deviceName = typeof req.body?.deviceName === 'string'
        ? req.body.deviceName.trim().slice(0, 80)
        : '';
      const platform = typeof req.body?.platform === 'string' ? req.body.platform : '';
      if (!deviceName) throw new DevicePairingError(400, 'Nama perangkat harus diisi.');
      if (!ALLOWED_PLATFORMS.has(platform)) throw new DevicePairingError(400, 'Platform perangkat tidak valid.');

      const code = `HND-LINK-${randomBytes(12).toString('hex').toUpperCase()}`;
      const deviceId = `dev_${randomBytes(12).toString('hex')}`;
      const expiresAtMs = Date.now() + PAIRING_TTL_MS;
      const firestore = getFirebaseAdminFirestore();
      const expiredRequests = await firestore
        .collection('devicePairingRequests')
        .where('expiresAtMs', '<=', Date.now())
        .limit(100)
        .get();
      if (!expiredRequests.empty) {
        const cleanup = firestore.batch();
        expiredRequests.docs.forEach((expired) => cleanup.delete(expired.ref));
        await cleanup.commit();
      }
      await firestore.collection('devicePairingRequests').doc(code).create({
        code,
        deviceId,
        deviceName,
        platform,
        publicKeyJwk: getPublicJwk(req.body?.publicKeyJwk),
        status: 'pending',
        expiresAtMs,
        createdAt: FieldValue.serverTimestamp(),
      });
      res.json({ code, deviceId, expiresAtMs, expiresInSec: PAIRING_TTL_MS / 1000 });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/api/device-pairing/details/:code', async (req, res) => {
    try {
      const code = getCode(req.params.code);
      const requestDoc = await getFirebaseAdminFirestore().collection('devicePairingRequests').doc(code).get();
      const pairing = requestDoc.data();
      if (!pairing || pairing.status !== 'pending' || Number(pairing.expiresAtMs) <= Date.now()) {
        throw new DevicePairingError(410, 'QR pairing sudah kedaluwarsa atau sudah dipakai.');
      }
      res.json({
        code,
        deviceName: pairing.deviceName,
        platform: pairing.platform,
        publicKeyJwk: pairing.publicKeyJwk,
        expiresAtMs: pairing.expiresAtMs,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/device-pairing/authorize', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const code = getCode(req.body?.code);
      const firestore = getFirebaseAdminFirestore();
      const requestRef = firestore.collection('devicePairingRequests').doc(code);
      const accountRef = firestore.collection('_devicePairingAccounts').doc(uid);
      const deviceQuery = firestore.collection('users').doc(uid).collection('devices');
      const pendingQuery = firestore.collection('devicePairingRequests').where('authorizedUid', '==', uid);

      const authorized = await firestore.runTransaction(async (transaction) => {
        const [requestSnapshot, deviceSnapshot, pendingSnapshot] = await Promise.all([
          transaction.get(requestRef),
          transaction.get(deviceQuery),
          transaction.get(pendingQuery),
          transaction.get(accountRef),
        ]);
        const requestData = requestSnapshot.data();
        if (!requestData || requestData.status !== 'pending' || Number(requestData.expiresAtMs) <= Date.now()) {
          throw new DevicePairingError(410, 'QR pairing sudah kedaluwarsa atau sudah dipakai.');
        }
        const reserved = pendingSnapshot.docs.filter((item) =>
          item.data().status === 'authorized' && Number(item.data().reservationExpiresAtMs) > Date.now()
        ).length;
        if (deviceSnapshot.size + reserved >= MAX_ACCOUNT_DEVICES) {
          throw new DevicePairingError(409, 'Akun ini sudah mencapai batas 3 perangkat. Cabut perangkat lama sebelum menautkan yang baru.');
        }
        transaction.update(requestRef, {
          status: 'authorized',
          authorizedUid: uid,
          authorizedAt: FieldValue.serverTimestamp(),
          reservationExpiresAtMs: Date.now() + PAIRING_TTL_MS,
        });
        transaction.set(accountRef, {
          reservedSlots: reserved + 1,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { deviceId: String(requestData.deviceId), deviceName: String(requestData.deviceName) };
      });

      const customToken = await getAuth(getFirebaseAdminApp()).createCustomToken(uid, {
        handrawinaDeviceId: authorized.deviceId,
      });
      res.json({ customToken, deviceId: authorized.deviceId, deviceName: authorized.deviceName, uid });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/api/device-pairing/complete', async (req, res) => {
    try {
      const uid = await authenticatedUid(req);
      const code = getCode(req.body?.code);
      const envelope = req.body?.envelope;
      if (
        !envelope || typeof envelope !== 'object' ||
        typeof envelope.ephemeralPublicKeyJwk !== 'object' ||
        typeof envelope.ivBase64 !== 'string' || envelope.ivBase64.length > 64 ||
        typeof envelope.ciphertextBase64 !== 'string' || envelope.ciphertextBase64.length > 12000
      ) {
        throw new DevicePairingError(400, 'Paket kunci terenkripsi tidak valid.');
      }
      getPublicJwk(envelope.ephemeralPublicKeyJwk);

      const firestore = getFirebaseAdminFirestore();
      const requestRef = firestore.collection('devicePairingRequests').doc(code);
      const accountRef = firestore.collection('_devicePairingAccounts').doc(uid);
      const deviceCollection = firestore.collection('users').doc(uid).collection('devices');
      const pendingQuery = firestore.collection('devicePairingRequests').where('authorizedUid', '==', uid);
      await firestore.runTransaction(async (transaction) => {
        const [requestSnapshot, deviceSnapshot, pendingSnapshot] = await Promise.all([
          transaction.get(requestRef),
          transaction.get(deviceCollection),
          transaction.get(pendingQuery),
          transaction.get(accountRef),
        ]);
        const requestData = requestSnapshot.data();
        if (
          !requestData || requestData.status !== 'authorized' || requestData.authorizedUid !== uid ||
          Number(requestData.reservationExpiresAtMs) <= Date.now()
        ) {
          throw new DevicePairingError(410, 'Persetujuan pairing kedaluwarsa. Silakan pindai QR baru.');
        }
        const reserved = pendingSnapshot.docs.filter((item) =>
          item.data().status === 'authorized' && Number(item.data().reservationExpiresAtMs) > Date.now()
        ).length;
        if (deviceSnapshot.size + reserved > MAX_ACCOUNT_DEVICES) {
          throw new DevicePairingError(409, 'Batas 3 perangkat sudah tercapai.');
        }
        const deviceId = String(requestData.deviceId);
        const deviceRef = deviceCollection.doc(deviceId);
        transaction.create(deviceRef, {
          deviceId,
          ownerUid: uid,
          deviceIndex: deviceSnapshot.size,
          name: String(requestData.deviceName),
          platform: String(requestData.platform),
          isPrimary: false,
          online: true,
          advSignatureShort: `pair-${deviceId.slice(-12)}`,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        transaction.update(requestRef, {
          status: 'completed',
          encryptedEnvelope: envelope,
          completedAt: FieldValue.serverTimestamp(),
        });
        transaction.set(accountRef, {
          reservedSlots: Math.max(0, reserved - 1),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/api/device-pairing/status/:code', async (req, res) => {
    try {
      const code = getCode(req.params.code);
      const requestDoc = await getFirebaseAdminFirestore().collection('devicePairingRequests').doc(code).get();
      const pairing = requestDoc.data();
      if (!pairing || Number(pairing.expiresAtMs) <= Date.now()) {
        throw new DevicePairingError(410, 'Permintaan pairing sudah kedaluwarsa.');
      }
      if (pairing.status === 'completed' && pairing.encryptedEnvelope) {
        res.json({ status: 'completed', envelope: pairing.encryptedEnvelope, uid: pairing.authorizedUid });
        return;
      }
      res.json({ status: pairing.status === 'authorized' ? 'authorized' : 'pending' });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
