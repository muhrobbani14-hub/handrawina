import { createHash } from 'node:crypto';
import { cert, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { sendNotification, setVapidDetails } from 'web-push';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

const ADMIN_APP_NAME = 'handrawina-web-push';
const MAX_WEB_PUSH_BATCH = 50;
const ALLOWED_PUSH_HOSTS = new Set([
  'fcm.googleapis.com',
  'push.services.mozilla.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

export interface WebPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export class WebPushConfigurationError extends Error {}
export class WebPushAuthorizationError extends Error {}

function normalizeWebPushKey(value: unknown, expectedBytes: number): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 256 ||
    !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)
  ) {
    return null;
  }
  const base64url = value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const decoded = Buffer.from(base64url, 'base64url');
  return decoded.byteLength === expectedBytes ? decoded.toString('base64url') : null;
}

export function normalizeWebPushSubscription(value: unknown): WebPushSubscription | null {
  if (!value || typeof value !== 'object' || !('endpoint' in value) || !('keys' in value)) {
    return null;
  }

  const endpoint = value.endpoint;
  const keys = value.keys;
  if (
    typeof endpoint !== 'string' ||
    endpoint.length > 4096 ||
    !keys ||
    typeof keys !== 'object' ||
    !('p256dh' in keys) ||
    !('auth' in keys)
  ) {
    return null;
  }

  const p256dh = normalizeWebPushKey(keys.p256dh, 65);
  const auth = normalizeWebPushKey(keys.auth, 16);
  if (!p256dh || !auth) return null;

  try {
    const url = new URL(endpoint);
    const hostname = url.hostname.toLowerCase();
    const validEndpoint = (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname.length > 1 &&
      !url.hash &&
      (ALLOWED_PUSH_HOSTS.has(hostname) ||
        hostname === 'notify.windows.com' ||
        hostname.endsWith('.notify.windows.com'))
    );
    return validEndpoint ? { endpoint, keys: { p256dh, auth } } : null;
  } catch {
    return null;
  }
}

export function isValidWebPushSubscription(value: unknown): value is WebPushSubscription {
  return normalizeWebPushSubscription(value) !== null;
}

export function isAuthorizedWebPushMessage(params: {
  senderUid: string;
  conversationId: string;
  participantIds: unknown;
  messageSenderId: unknown;
  messageConversationId: unknown;
  messageKind: unknown;
}): boolean {
  return (
    Array.isArray(params.participantIds) &&
    params.participantIds.includes(params.senderUid) &&
    params.messageSenderId === params.senderUid &&
    params.messageConversationId === params.conversationId &&
    typeof params.messageKind === 'string' &&
    ['text', 'voice', 'media', 'product'].includes(params.messageKind)
  );
}

export function getFirebaseAdminApp() {
  const existingApp = getApps().find((app) => app.name === ADMIN_APP_NAME);
  if (existingApp) return existingApp;

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (!serviceAccountJson) {
    throw new WebPushConfigurationError(
      'Push server belum memiliki service account untuk mengakses Firestore.'
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(serviceAccountJson) as Record<string, unknown>;
  } catch {
    throw new WebPushConfigurationError('FIREBASE_SERVICE_ACCOUNT_JSON bukan JSON yang valid.');
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  if (!projectId || !clientEmail || !privateKey) {
    throw new WebPushConfigurationError(
      'Service account harus berisi project_id, client_email, dan private_key.'
    );
  }
  if (projectId !== firebaseConfig.projectId) {
    throw new WebPushConfigurationError(
      'Service account harus berasal dari project Firebase aplikasi ini.'
    );
  }

  const serviceAccount: ServiceAccount = { projectId, clientEmail, privateKey };
  return initializeApp(
    { credential: cert(serviceAccount), projectId },
    ADMIN_APP_NAME
  );
}

export function getFirebaseAdminFirestore() {
  return getFirestore(getFirebaseAdminApp(), firebaseConfig.firestoreDatabaseId);
}

function getWebPushSubscriptionId(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

function getUserId(uid: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) {
    throw new WebPushAuthorizationError('Identitas akun tidak valid.');
  }
  return uid;
}

function getNotificationSubscriptionCollection(uid: string) {
  return getFirebaseAdminFirestore()
    .collection('users')
    .doc(getUserId(uid))
    .collection('notificationSubscriptions');
}

export async function registerWebPushSubscription(
  uid: string,
  subscription: WebPushSubscription
): Promise<void> {
  if (!isValidWebPushSubscription(subscription)) {
    throw new WebPushAuthorizationError('Langganan Web Push tidak valid.');
  }
  const firestore = getFirebaseAdminFirestore();
  const subscriptionId = getWebPushSubscriptionId(subscription.endpoint);
  const subscriptionRef = firestore.collection('_webPushSubscriptions').doc(subscriptionId);
  const userSubscriptionRef = getNotificationSubscriptionCollection(uid).doc(subscriptionId);
  await firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(subscriptionRef);
    const previousOwnerUid = existing.data()?.ownerUid;
    if (
      typeof previousOwnerUid === 'string' &&
      previousOwnerUid !== uid &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(previousOwnerUid)
    ) {
      transaction.delete(
        firestore
          .collection('users')
          .doc(previousOwnerUid)
          .collection('notificationSubscriptions')
          .doc(subscriptionId)
      );
    }
    const registration = {
      subscription,
      ownerUid: uid,
      platform: 'web',
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.set(subscriptionRef, registration);
    transaction.set(userSubscriptionRef, {
      subscription,
      platform: 'web',
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

export async function unregisterWebPushSubscription(
  uid: string,
  subscription: WebPushSubscription
): Promise<void> {
  if (!isValidWebPushSubscription(subscription)) {
    throw new WebPushAuthorizationError('Langganan Web Push tidak valid.');
  }
  const firestore = getFirebaseAdminFirestore();
  const subscriptionId = getWebPushSubscriptionId(subscription.endpoint);
  const subscriptionRef = firestore.collection('_webPushSubscriptions').doc(subscriptionId);
  const userSubscriptionRef = getNotificationSubscriptionCollection(uid).doc(subscriptionId);
  await firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(subscriptionRef);
    if (existing.data()?.ownerUid !== uid) return;
    transaction.delete(subscriptionRef);
    transaction.delete(userSubscriptionRef);
  });
}

export async function unregisterLegacyWebPushToken(uid: string, token: string): Promise<void> {
  const firestore = getFirebaseAdminFirestore();
  const tokenId = createHash('sha256').update(token).digest('hex');
  const tokenRef = firestore.collection('_webPushTokens').doc(tokenId);
  const userTokenRef = firestore
    .collection('users')
    .doc(getUserId(uid))
    .collection('notificationTokens')
    .doc(tokenId);
  await firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(tokenRef);
    if (existing.data()?.ownerUid !== uid) return;
    transaction.delete(tokenRef);
    transaction.delete(userTokenRef);
  });
}

export async function registerNativePushToken(
  uid: string,
  token: string,
  platform: 'android'
): Promise<void> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096 || token.trim() !== token) {
    throw new WebPushAuthorizationError('Token notifikasi perangkat tidak valid.');
  }
  const firestore = getFirebaseAdminFirestore();
  const tokenId = createHash('sha256').update(token).digest('hex');
  const tokenRef = firestore.collection('_webPushTokens').doc(tokenId);
  const userTokenRef = firestore
    .collection('users')
    .doc(getUserId(uid))
    .collection('notificationTokens')
    .doc(tokenId);
  await firestore.runTransaction(async (transaction) => {
    const existing = await transaction.get(tokenRef);
    const previousOwnerUid = existing.data()?.ownerUid;
    if (typeof previousOwnerUid === 'string' && previousOwnerUid !== uid && /^[a-zA-Z0-9_-]{1,128}$/.test(previousOwnerUid)) {
      transaction.delete(
        firestore.collection('users').doc(previousOwnerUid).collection('notificationTokens').doc(tokenId)
      );
    }
    const registration = { token, platform, ownerUid: uid, updatedAt: FieldValue.serverTimestamp() };
    transaction.set(tokenRef, registration);
    transaction.set(userTokenRef, { token, platform, updatedAt: FieldValue.serverTimestamp() });
  });
}

interface NativePushTarget {
  uid: string;
  token: string;
  ref: FirebaseFirestore.DocumentReference;
}

async function getNativePushTargets(
  firestore: FirebaseFirestore.Firestore,
  uids: string[]
): Promise<NativePushTarget[]> {
  const snapshots = await Promise.all(
    uids.map((uid) => firestore.collection('users').doc(uid).collection('notificationTokens').get())
  );
  const targets = snapshots.flatMap((snapshot, index) =>
    snapshot.docs.flatMap((document) => {
      const value = document.data();
      return typeof value.token === 'string' && value.platform === 'android'
        ? [{ uid: uids[index], token: value.token, ref: document.ref }]
        : [];
    })
  );
  return Array.from(new Map(targets.map((target) => [target.token, target])).values());
}

async function sendNativePush(
  targets: NativePushTarget[],
  notification: { title: string; body: string },
  data: Record<string, string>,
  ttlSeconds: number
): Promise<void> {
  if (targets.length === 0) return;
  const firestore = getFirebaseAdminFirestore();
  const messaging = getMessaging(getFirebaseAdminApp());
  const invalidTokens: Promise<unknown>[] = [];
  let firstFailure: Error | undefined;
  for (let offset = 0; offset < targets.length; offset += 500) {
    const batch = targets.slice(offset, offset + 500);
    const result = await messaging.sendEachForMulticast({
      tokens: batch.map((target) => target.token),
      notification,
      data,
      android: {
        priority: 'high',
        ttl: ttlSeconds * 1000,
        notification: {
          channelId: data.type === 'incoming-call' ? 'handrawina-calls' : 'handrawina-messages',
          sound: 'default',
        },
      },
    });
    result.responses.forEach((response, index) => {
      const code = response.error?.code;
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
        const target = batch[index];
        invalidTokens.push(target.ref.delete());
        invalidTokens.push(
          firestore.collection('_webPushTokens').doc(createHash('sha256').update(target.token).digest('hex')).delete()
        );
      } else if (response.error && !firstFailure) {
        firstFailure = response.error;
      }
    });
  }
  await Promise.all(invalidTokens);
  if (firstFailure) throw firstFailure;
}

function getWebPushConfiguration(): void {
  const publicKey = process.env.WEB_PUSH_PUBLIC_KEY?.trim() ?? '';
  const privateKey = process.env.WEB_PUSH_PRIVATE_KEY?.trim() ?? '';
  const subject = process.env.WEB_PUSH_SUBJECT?.trim() ?? '';
  if (!publicKey || !privateKey || !subject) {
    throw new WebPushConfigurationError(
      'WEB_PUSH_PUBLIC_KEY, WEB_PUSH_PRIVATE_KEY, dan WEB_PUSH_SUBJECT harus dikonfigurasi.'
    );
  }
  try {
    setVapidDetails(subject, publicKey, privateKey);
  } catch {
    throw new WebPushConfigurationError('Konfigurasi kunci VAPID Web Push tidak valid.');
  }
}

function getPushErrorStatus(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'statusCode' in error &&
    typeof error.statusCode === 'number'
    ? error.statusCode
    : undefined;
}

export async function sendWebPushForMessage(params: {
  senderUid: string;
  conversationId: string;
  messageId: string;
}): Promise<void> {
  if (
    !/^[a-zA-Z0-9_-]{1,128}$/.test(params.conversationId) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(params.messageId)
  ) {
    throw new WebPushAuthorizationError('Identitas pesan tidak valid.');
  }

  const app = getFirebaseAdminApp();
  const firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);
  const conversationRef = firestore.collection('conversations').doc(params.conversationId);
  const messageRef = conversationRef.collection('messages').doc(params.messageId);
  const [conversationSnapshot, messageSnapshot] = await Promise.all([
    conversationRef.get(),
    messageRef.get(),
  ]);
  if (!conversationSnapshot.exists || !messageSnapshot.exists) {
    throw new WebPushAuthorizationError('Pesan atau percakapan tidak ditemukan.');
  }

  const conversation = conversationSnapshot.data();
  const message = messageSnapshot.data();
  const participantIds: unknown[] = Array.isArray(conversation?.participantIds)
    ? conversation.participantIds
    : [];
  if (
    !isAuthorizedWebPushMessage({
      senderUid: params.senderUid,
      conversationId: params.conversationId,
      participantIds,
      messageSenderId: message?.senderId,
      messageConversationId: message?.conversationId,
      messageKind: message?.kind,
    })
  ) {
    throw new WebPushAuthorizationError(
      'Akun tidak berwenang mengirim notifikasi untuk pesan ini.'
    );
  }

  const recipientUids = Array.from(
    new Set(
      participantIds.filter(
        (participantId: unknown): participantId is string =>
          typeof participantId === 'string' &&
          participantId !== params.senderUid &&
          /^[a-zA-Z0-9_-]{1,128}$/.test(participantId)
      )
    )
  );
  const muteSnapshots = await Promise.all(
    recipientUids.map((uid) =>
      firestore
        .collection('users')
        .doc(uid)
        .collection('mutedConversations')
        .doc(params.conversationId)
        .get()
    )
  );
  const mutedRecipientUids = new Set(
    muteSnapshots.flatMap((snapshot, index) => (snapshot.exists ? [recipientUids[index]] : []))
  );
  const unmutedRecipientUids = recipientUids.filter((uid) => !mutedRecipientUids.has(uid));
  if (unmutedRecipientUids.length === 0) return;

  const subscriptionSnapshots = await Promise.all(
    unmutedRecipientUids.map((uid) => getNotificationSubscriptionCollection(uid).get())
  );
  const subscriptionDocuments = subscriptionSnapshots.flatMap((snapshot) =>
    snapshot.docs.flatMap((document) => {
      const subscription = document.data().subscription;
      return isValidWebPushSubscription(subscription)
        ? [{ subscription, ref: document.ref }]
        : [];
    })
  );
  const uniqueSubscriptions = Array.from(
    new Map(
      subscriptionDocuments.map((entry) => [entry.subscription.endpoint, entry])
    ).values()
  );
  const nativeTargets = await getNativePushTargets(firestore, unmutedRecipientUids);
  if (uniqueSubscriptions.length === 0 && nativeTargets.length === 0) return;

  if (uniqueSubscriptions.length > 0) getWebPushConfiguration();
  const dispatchRef = messageRef.collection('pushDispatch').doc('sent');
  const claimed = await firestore.runTransaction(async (transaction) => {
    const dispatch = await transaction.get(dispatchRef);
    if (dispatch.exists) return false;
    transaction.create(dispatchRef, {
      senderUid: params.senderUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (!claimed) return;

  const notification = {
    title: 'Pesan baru',
    body: 'Kamu menerima pesan baru di Handrawina.',
  };
  const payload = JSON.stringify({
    ...notification,
    conversationId: params.conversationId,
  });
  try {
    for (let offset = 0; offset < uniqueSubscriptions.length; offset += MAX_WEB_PUSH_BATCH) {
      const batch = uniqueSubscriptions.slice(offset, offset + MAX_WEB_PUSH_BATCH);
      const outcomes = await Promise.all(
        batch.map(async (entry) => {
          try {
            await sendNotification(entry.subscription, payload, { TTL: 3600 });
            return null;
          } catch (error) {
            const status = getPushErrorStatus(error);
            if (status === 404 || status === 410) {
              await entry.ref.delete();
              return null;
            }
            return error;
          }
        })
      );
      const failedPush = outcomes.find((outcome) => outcome !== null);
      if (failedPush) throw failedPush;
    }
    await sendNativePush(
      nativeTargets,
      notification,
      { type: 'message', conversationId: params.conversationId },
      3600
    );
  } catch (error) {
    await dispatchRef.delete();
    throw error;
  }
}

export async function sendWebPushForCall(params: {
  senderUid: string;
  callRoomCode: string;
  callType: 'direct' | 'group';
}): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(params.callRoomCode)) {
    throw new WebPushAuthorizationError('Identitas panggilan tidak valid.');
  }

  const firestore = getFirebaseAdminFirestore();
  const collectionName = params.callType === 'group' ? 'groupCallRooms' : 'callRooms';
  const callRef = firestore.collection(collectionName).doc(params.callRoomCode);
  const callSnapshot = await callRef.get();
  if (!callSnapshot.exists) {
    throw new WebPushAuthorizationError('Panggilan tidak ditemukan.');
  }

  const call = callSnapshot.data() ?? {};
  let recipientUids: string[] = [];
  if (params.callType === 'direct') {
    const participantIds = Array.isArray(call.participantIds) ? call.participantIds : [];
    if (
      call.hostUid !== params.senderUid ||
      !participantIds.includes(params.senderUid) ||
      participantIds.length !== 2
    ) {
      throw new WebPushAuthorizationError('Akun tidak berwenang mengirim notifikasi panggilan ini.');
    }
    if (call.status !== 'ringing') return;
    if (
      typeof call.conversationId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(call.conversationId)
    ) {
      throw new WebPushAuthorizationError('Akun tidak berwenang mengirim notifikasi panggilan ini.');
    }
    const conversationSnapshot = await firestore.collection('conversations').doc(call.conversationId).get();
    const conversation = conversationSnapshot.data();
    if (
      !conversationSnapshot.exists ||
      conversation?.kind !== 'direct' ||
      !Array.isArray(conversation.participantIds) ||
      !participantIds.every((uid) => conversation.participantIds.includes(uid))
    ) {
      throw new WebPushAuthorizationError('Panggilan tidak cocok dengan obrolan langsung.');
    }
    const peerUid = participantIds.find((uid): uid is string => typeof uid === 'string' && uid !== params.senderUid);
    if (!peerUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(peerUid)) return;
    const [senderBlock, recipientBlock] = await Promise.all([
      firestore.collection('users').doc(params.senderUid).collection('blockedUsers').doc(peerUid).get(),
      firestore.collection('users').doc(peerUid).collection('blockedUsers').doc(params.senderUid).get(),
    ]);
    if (senderBlock.exists || recipientBlock.exists) return;
    recipientUids = [peerUid];
  } else {
    const invitedUids = Array.isArray(call.invitedUids) ? call.invitedUids : [];
    if (
      call.hostUid !== params.senderUid ||
      !invitedUids.length ||
      invitedUids.some((uid) => typeof uid !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(uid))
    ) {
      throw new WebPushAuthorizationError('Akun tidak berwenang mengirim notifikasi panggilan grup ini.');
    }
    if (call.status !== 'ringing') return;
    recipientUids = Array.from(new Set(invitedUids as string[])).filter((uid) => uid !== params.senderUid);
  }

  const subscriptionSnapshots = await Promise.all(
    recipientUids.map((uid) => getNotificationSubscriptionCollection(uid).get())
  );
  const subscriptionDocuments = subscriptionSnapshots.flatMap((snapshot) =>
    snapshot.docs.flatMap((document) => {
      const subscription = document.data().subscription;
      return isValidWebPushSubscription(subscription)
        ? [{ subscription, ref: document.ref }]
        : [];
    })
  );
  const uniqueSubscriptions = Array.from(
    new Map(subscriptionDocuments.map((entry) => [entry.subscription.endpoint, entry])).values()
  );
  const nativeTargets = await getNativePushTargets(firestore, recipientUids);
  if (uniqueSubscriptions.length === 0 && nativeTargets.length === 0) return;

  if (uniqueSubscriptions.length > 0) getWebPushConfiguration();
  const dispatchRef = callRef.collection('pushDispatch').doc('sent');
  const claimed = await firestore.runTransaction(async (transaction) => {
    const dispatch = await transaction.get(dispatchRef);
    if (dispatch.exists) return false;
    transaction.create(dispatchRef, {
      senderUid: params.senderUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (!claimed) return;

  const payload = JSON.stringify({
    type: 'incoming-call',
    title: 'Panggilan masuk · Handrawina',
    body: params.callType === 'group' ? 'Kamu diundang ke panggilan grup.' : 'Kamu menerima panggilan langsung.',
    callRoomCode: params.callRoomCode,
    callType: params.callType,
  });
  const nativeNotification = {
    title: 'Panggilan masuk · Handrawina',
    body: params.callType === 'group' ? 'Kamu diundang ke panggilan grup.' : 'Kamu menerima panggilan langsung.',
  };
  try {
    const outcomes = await Promise.all(
      uniqueSubscriptions.map(async (entry) => {
        try {
          await sendNotification(entry.subscription, payload, { TTL: 60 });
          return null;
        } catch (error) {
          const status = getPushErrorStatus(error);
          if (status === 404 || status === 410) {
            await entry.ref.delete();
            return null;
          }
          return error;
        }
      })
    );
    const failedPush = outcomes.find((outcome) => outcome !== null);
    if (failedPush) throw failedPush;
    await sendNativePush(
      nativeTargets,
      nativeNotification,
      { type: 'incoming-call', callRoomCode: params.callRoomCode, callType: params.callType },
      60
    );
  } catch (error) {
    await dispatchRef.delete();
    throw error;
  }
}
