import { auth } from '../firebase';
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { apiUrl } from './apiUrl';

interface WebPushSubscriptionData {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

const SAVED_SUBSCRIPTION_KEY = 'handrawina-web-push-subscription';
const SAVED_FCM_TOKEN_KEY = 'handrawina-web-push-token';
const SAVED_UID_KEY = 'handrawina-web-push-uid';
const VAPID_PUBLIC_KEY = import.meta.env.VITE_WEB_PUSH_PUBLIC_KEY?.trim() ?? '';

function isAndroidNativeApp(): boolean {
  return Capacitor.getPlatform() === 'android';
}

export function isWebPushClientConfigured(): boolean {
  return isAndroidNativeApp() || VAPID_PUBLIC_KEY.length > 0;
}

function decodeVapidPublicKey(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return buffer;
}

function normalizeBase64Url(value: string): string {
  return value
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function encodeApplicationServerKey(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getSubscriptionData(subscription: PushSubscription): WebPushSubscriptionData {
  const data = subscription.toJSON();
  const p256dh = data.keys?.p256dh ?? (() => {
    const key = subscription.getKey('p256dh');
    return key ? encodeApplicationServerKey(key) : undefined;
  })();
  const authKey = data.keys?.auth ?? (() => {
    const key = subscription.getKey('auth');
    return key ? encodeApplicationServerKey(key) : undefined;
  })();
  if (!subscription.endpoint || !p256dh || !authKey) {
    throw new Error('Browser tidak menghasilkan data langganan Web Push yang lengkap.');
  }
  return {
    endpoint: subscription.endpoint,
    keys: {
      p256dh: normalizeBase64Url(p256dh),
      auth: normalizeBase64Url(authKey),
    },
  };
}

async function postPushRequest(
  path: string,
  body: Record<string, unknown>
): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Masuk terlebih dahulu untuk mengatur notifikasi.');
  const response = await fetch(apiUrl(path), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await user.getIdToken()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const responseText = await response.text();
  let payload: { error?: unknown } = {};
  if (responseText) {
    try {
      payload = JSON.parse(responseText) as { error?: unknown };
    } catch {
      if (!response.ok) throw new Error('Server notifikasi mengembalikan respons yang tidak valid.');
    }
  }
  if (!response.ok) {
    const message = typeof payload.error === 'string' ? payload.error : 'Permintaan notifikasi gagal.';
    throw new Error(message);
  }
}

function readSavedSubscription(): unknown | null {
  const saved = localStorage.getItem(SAVED_SUBSCRIPTION_KEY);
  if (!saved) return null;
  try {
    return JSON.parse(saved) as unknown;
  } catch {
    return null;
  }
}

export async function registerWebPushNotifications(options: {
  requestPermission?: boolean;
} = {}): Promise<void> {
  if (isAndroidNativeApp()) {
    await registerNativePushNotifications(options);
    return;
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    throw new Error('Browser ini tidak mendukung notifikasi.');
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('Browser ini tidak mendukung Web Push.');
  }
  if (!VAPID_PUBLIC_KEY) {
    throw new Error('Kunci publik Web Push belum dikonfigurasi pada VITE_WEB_PUSH_PUBLIC_KEY.');
  }

  const permission = Notification.permission === 'granted'
    ? 'granted'
    : options.requestPermission
      ? await Notification.requestPermission()
      : Notification.permission;
  if (permission !== 'granted') {
    throw new Error('Izin notifikasi belum diberikan di browser.');
  }

  const applicationServerKey = decodeVapidPublicKey(VAPID_PUBLIC_KEY);
  const serviceWorkerRegistration = await navigator.serviceWorker.register(
    '/service-worker.js',
    { scope: '/' }
  );
  await navigator.serviceWorker.ready;

  let subscription = await serviceWorkerRegistration.pushManager.getSubscription();
  let outdatedSubscriptionData: WebPushSubscriptionData | null = null;
  if (
    subscription &&
    (!subscription.options.applicationServerKey ||
      encodeApplicationServerKey(subscription.options.applicationServerKey) !==
        normalizeBase64Url(VAPID_PUBLIC_KEY))
  ) {
    outdatedSubscriptionData = getSubscriptionData(subscription);
    await subscription.unsubscribe();
    subscription = null;
  }
  if (!subscription) {
    subscription = await serviceWorkerRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
  }

  const subscriptionData = getSubscriptionData(subscription);
  await postPushRequest('/api/push/register', { subscription: subscriptionData });
  localStorage.setItem(SAVED_SUBSCRIPTION_KEY, JSON.stringify(subscriptionData));
  localStorage.setItem(SAVED_UID_KEY, auth.currentUser?.uid ?? '');

  if (outdatedSubscriptionData) {
    try {
      await postPushRequest('/api/push/unregister', {
        subscription: outdatedSubscriptionData,
      });
    } catch (error) {
      console.error('Unable to remove the previous Web Push subscription:', error);
    }
  }
  const legacyToken = localStorage.getItem(SAVED_FCM_TOKEN_KEY);
  if (legacyToken) {
    try {
      await postPushRequest('/api/push/unregister', { token: legacyToken });
      localStorage.removeItem(SAVED_FCM_TOKEN_KEY);
    } catch (error) {
      console.error('Unable to remove the previous FCM token:', error);
    }
  }
}

export async function unregisterWebPushNotifications(): Promise<void> {
  if (isAndroidNativeApp()) {
    const token = localStorage.getItem(SAVED_FCM_TOKEN_KEY);
    let unregisterError: unknown;
    if (token) {
      try {
        await postPushRequest('/api/push/unregister', { token });
      } catch (error) {
        unregisterError = error;
      }
    }
    try {
      await PushNotifications.unregister();
    } catch (error) {
      unregisterError ??= error;
    }
    localStorage.removeItem(SAVED_FCM_TOKEN_KEY);
    localStorage.removeItem(SAVED_UID_KEY);
    if (unregisterError) {
      throw unregisterError instanceof Error
        ? unregisterError
        : new Error('Langganan notifikasi tidak berhasil dihapus sepenuhnya.');
    }
    return;
  }
  let unregisterError: unknown;
  const subscriptionData = readSavedSubscription();
  const legacyToken = localStorage.getItem(SAVED_FCM_TOKEN_KEY);
  let browserSubscription: PushSubscription | null = null;

  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    browserSubscription = (await registration?.pushManager.getSubscription()) ?? null;
  } catch (error) {
    unregisterError = error;
  }

  let activeSubscriptionData = subscriptionData;
  if (browserSubscription) {
    try {
      activeSubscriptionData = getSubscriptionData(browserSubscription);
    } catch (error) {
      unregisterError ??= error;
    }
  }
  if (activeSubscriptionData) {
    try {
      await postPushRequest('/api/push/unregister', {
        subscription: activeSubscriptionData,
      });
    } catch (error) {
      unregisterError ??= error;
    }
  }
  if (legacyToken) {
    try {
      await postPushRequest('/api/push/unregister', { token: legacyToken });
    } catch (error) {
      unregisterError ??= error;
    }
  }

  if (browserSubscription) {
    try {
      await browserSubscription.unsubscribe();
    } catch (error) {
      unregisterError ??= error;
    }
  }

  localStorage.removeItem(SAVED_SUBSCRIPTION_KEY);
  localStorage.removeItem(SAVED_FCM_TOKEN_KEY);
  localStorage.removeItem(SAVED_UID_KEY);
  if (unregisterError) {
    throw unregisterError instanceof Error
      ? unregisterError
      : new Error('Langganan notifikasi tidak berhasil dihapus sepenuhnya.');
  }
}

export async function notifyWebPushRecipients(params: {
  conversationId: string;
  messageId: string;
}): Promise<void> {
  await postPushRequest('/api/push/notify-message', params);
}

export async function notifyWebPushIncomingCall(params: {
  callRoomCode: string;
  callType: 'direct' | 'group';
}): Promise<void> {
  await postPushRequest('/api/push/notify-call', params);
}

export function hasSavedWebPushSubscription(): boolean {
  if (isAndroidNativeApp()) {
    return (
      typeof window !== 'undefined' &&
      Boolean(localStorage.getItem(SAVED_FCM_TOKEN_KEY)) &&
      localStorage.getItem(SAVED_UID_KEY) === auth.currentUser?.uid
    );
  }
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    Notification.permission === 'granted' &&
    Boolean(localStorage.getItem(SAVED_SUBSCRIPTION_KEY)) &&
    localStorage.getItem(SAVED_UID_KEY) === auth.currentUser?.uid
  );
}

export function hasStoredWebPushSubscription(): boolean {
  return (
    typeof window !== 'undefined' &&
    (Boolean(localStorage.getItem(SAVED_SUBSCRIPTION_KEY)) ||
      Boolean(localStorage.getItem(SAVED_FCM_TOKEN_KEY)))
  );
}

export async function getPushPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (Capacitor.isNativePlatform()) {
    try {
      const permission = await PushNotifications.checkPermissions();
      return permission.receive === 'granted'
        ? 'granted'
        : permission.receive === 'denied'
          ? 'denied'
          : 'default';
    } catch {
      return 'unsupported';
    }
  }
  return typeof window !== 'undefined' && 'Notification' in window
    ? Notification.permission
    : 'unsupported';
}

async function registerNativePushNotifications(options: {
  requestPermission?: boolean;
}): Promise<void> {
  if (!isAndroidNativeApp()) {
    throw new Error('Notifikasi native FCM hanya tersedia di aplikasi Android.');
  }
  let permission = await PushNotifications.checkPermissions();
  if (permission.receive !== 'granted' && options.requestPermission) {
    permission = await PushNotifications.requestPermissions();
  }
  if (permission.receive !== 'granted') {
    throw new Error('Izin notifikasi belum diberikan di pengaturan Android.');
  }

  await Promise.all([
    PushNotifications.createChannel({
      id: 'handrawina-messages',
      name: 'Pesan Handrawina',
      description: 'Notifikasi pesan baru Handrawina.',
      importance: 4,
      vibration: true,
    }),
    PushNotifications.createChannel({
      id: 'handrawina-calls',
      name: 'Panggilan Handrawina',
      description: 'Peringatan panggilan masuk Handrawina.',
      importance: 5,
      vibration: true,
    }),
  ]);

  const registrationToken = await new Promise<string>(async (resolve, reject) => {
    let settled = false;
    let registrationListener: Awaited<ReturnType<typeof PushNotifications.addListener>> | null = null;
    let errorListener: Awaited<ReturnType<typeof PushNotifications.addListener>> | null = null;
    const timeoutId = window.setTimeout(() => finish(new Error('FCM tidak mengirim token perangkat.')), 20_000);
    const cleanup = async () => {
      window.clearTimeout(timeoutId);
      await Promise.allSettled([
        registrationListener?.remove(),
        errorListener?.remove(),
      ]);
    };
    const finish = (error?: Error, token?: string) => {
      if (settled) return;
      settled = true;
      void cleanup();
      if (error) reject(error);
      else resolve(token ?? '');
    };
    try {
      registrationListener = await PushNotifications.addListener('registration', ({ value }) => {
        finish(undefined, value);
      });
      errorListener = await PushNotifications.addListener('registrationError', (event) => {
        finish(new Error(event.error ?? 'Registrasi notifikasi gagal di perangkat.'));
      });
      await PushNotifications.register();
    } catch (error) {
      finish(error instanceof Error ? error : new Error('Registrasi notifikasi gagal di perangkat.'));
    }
  });
  if (!registrationToken) throw new Error('FCM tidak mengirim token perangkat.');

  await postPushRequest('/api/push/register-native', { token: registrationToken, platform: 'android' });
  localStorage.setItem(SAVED_FCM_TOKEN_KEY, registrationToken);
  localStorage.setItem(SAVED_UID_KEY, auth.currentUser?.uid ?? '');
}
