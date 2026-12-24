import express, { type Request, type Response } from 'express';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { verifyFirebaseIdToken } from './firebaseIdToken.ts';
import {
  normalizeWebPushSubscription,
  registerNativePushToken,
  registerWebPushSubscription,
  sendWebPushForCall,
  sendWebPushForMessage,
  unregisterLegacyWebPushToken,
  unregisterWebPushSubscription,
  WebPushAuthorizationError,
  WebPushConfigurationError,
  type WebPushSubscription,
} from './webPushAdmin.ts';

interface VerifiedUser {
  uid: string;
}

interface WebPushApiDependencies {
  verifyIdToken?: (idToken: string) => Promise<VerifiedUser>;
  registerSubscription?: (uid: string, subscription: WebPushSubscription) => Promise<void>;
  registerNativeToken?: (uid: string, token: string, platform: 'android') => Promise<void>;
  unregisterSubscription?: (uid: string, subscription: WebPushSubscription) => Promise<void>;
  unregisterLegacyToken?: (uid: string, token: string) => Promise<void>;
  notifyMessage?: (params: {
    senderUid: string;
    conversationId: string;
    messageId: string;
  }) => Promise<void>;
  notifyCall?: (params: {
    senderUid: string;
    callRoomCode: string;
    callType: 'direct' | 'group';
  }) => Promise<void>;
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

async function authenticateRequest(
  req: Request,
  verifyIdToken: NonNullable<WebPushApiDependencies['verifyIdToken']>
): Promise<VerifiedUser> {
  const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
  if (!match) throw new ApiError(401, 'Sesi Firebase diperlukan.');
  try {
    return await verifyIdToken(match[1]);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (INVALID_TOKEN_CODES.has(code)) {
      throw new ApiError(401, 'Sesi Firebase tidak valid atau sudah kedaluwarsa.');
    }
    throw new ApiError(503, 'Sesi Firebase tidak dapat diverifikasi saat ini.');
  }
}

function getErrorResponse(error: unknown): { status: number; message: string } {
  if (error instanceof ApiError) {
    return { status: error.statusCode, message: error.message };
  }
  if (error instanceof WebPushAuthorizationError) {
    return { status: 403, message: error.message };
  }
  if (error instanceof WebPushConfigurationError) {
    return { status: 503, message: error.message };
  }
  console.error('Web Push API failed:', error);
  return { status: 503, message: 'Layanan notifikasi belum tersedia.' };
}

function isValidLegacyToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 20 && value.length <= 4096;
}

function isValidNativePushToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length >= 20 && value.length <= 4096;
}

function isValidFirestoreId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function createWebPushApi(
  dependencies: WebPushApiDependencies = {}
): express.Router {
  const router = express.Router();
  const verifyIdToken =
    dependencies.verifyIdToken ??
    ((idToken: string) => verifyFirebaseIdToken(idToken, firebaseConfig.apiKey));
  const registerSubscription =
    dependencies.registerSubscription ?? registerWebPushSubscription;
  const registerNativeToken = dependencies.registerNativeToken ?? registerNativePushToken;
  const unregisterSubscription =
    dependencies.unregisterSubscription ?? unregisterWebPushSubscription;
  const unregisterLegacyToken =
    dependencies.unregisterLegacyToken ?? unregisterLegacyWebPushToken;
  const notifyMessage = dependencies.notifyMessage ?? sendWebPushForMessage;
  const notifyCall = dependencies.notifyCall ?? sendWebPushForCall;

  router.post('/api/push/register', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const user = await authenticateRequest(req, verifyIdToken);
      const subscription = normalizeWebPushSubscription(req.body?.subscription);
      if (!subscription) {
        throw new ApiError(400, 'Langganan Web Push tidak valid.');
      }
      await registerSubscription(user.uid, subscription);
      res.status(201).json({ ok: true });
    } catch (error) {
      const response = getErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  router.post('/api/push/register-native', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const user = await authenticateRequest(req, verifyIdToken);
      if (!isValidNativePushToken(req.body?.token) || req.body?.platform !== 'android') {
        throw new ApiError(400, 'Token notifikasi Android tidak valid.');
      }
      await registerNativeToken(user.uid, req.body.token, 'android');
      res.status(201).json({ ok: true });
    } catch (error) {
      const response = getErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  router.post('/api/push/unregister', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const user = await authenticateRequest(req, verifyIdToken);
      const hasSubscription = req.body?.subscription !== undefined;
      const hasLegacyToken = req.body?.token !== undefined;
      const subscription = hasSubscription
        ? normalizeWebPushSubscription(req.body.subscription)
        : null;
      if (
        (!hasSubscription && !hasLegacyToken) ||
        (hasSubscription && !subscription) ||
        (hasLegacyToken && !isValidLegacyToken(req.body.token))
      ) {
        throw new ApiError(400, 'Data langganan notifikasi tidak valid.');
      }
      if (hasSubscription) {
        await unregisterSubscription(user.uid, subscription!);
      }
      if (hasLegacyToken) {
        await unregisterLegacyToken(user.uid, req.body.token.trim());
      }
      res.json({ ok: true });
    } catch (error) {
      const response = getErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  router.post('/api/push/notify-message', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const user = await authenticateRequest(req, verifyIdToken);
      if (!isValidFirestoreId(req.body?.conversationId) || !isValidFirestoreId(req.body?.messageId)) {
        throw new ApiError(400, 'Identitas pesan tidak valid.');
      }
      await notifyMessage({
        senderUid: user.uid,
        conversationId: req.body.conversationId,
        messageId: req.body.messageId,
      });
      res.json({ ok: true });
    } catch (error) {
      const response = getErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  router.post('/api/push/notify-call', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const user = await authenticateRequest(req, verifyIdToken);
      if (
        !isValidFirestoreId(req.body?.callRoomCode) ||
        !['direct', 'group'].includes(req.body?.callType)
      ) {
        throw new ApiError(400, 'Identitas panggilan tidak valid.');
      }
      await notifyCall({
        senderUid: user.uid,
        callRoomCode: req.body.callRoomCode,
        callType: req.body.callType,
      });
      res.json({ ok: true });
    } catch (error) {
      const response = getErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  return router;
}
