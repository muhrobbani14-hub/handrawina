import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import {
  isAuthorizedWebPushMessage,
  isValidWebPushSubscription,
  normalizeWebPushSubscription,
  type WebPushSubscription,
} from './webPushAdmin';
import { createWebPushApi } from './webPushApi';

const validSubscription: WebPushSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint',
  keys: {
    p256dh: 'A'.repeat(87),
    auth: 'B'.repeat(22),
  },
};
const normalizedSubscription = normalizeWebPushSubscription(validSubscription)!;

async function withPushApi(
  api: ReturnType<typeof createWebPushApi>,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = express().use(express.json()).use(api).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

function createTestPushApi(overrides: {
  registerSubscription?: (uid: string, subscription: WebPushSubscription) => Promise<void>;
  unregisterSubscription?: (uid: string, subscription: WebPushSubscription) => Promise<void>;
  unregisterLegacyToken?: (uid: string, token: string) => Promise<void>;
  notifyMessage?: (params: {
    senderUid: string;
    conversationId: string;
    messageId: string;
  }) => Promise<void>;
} = {}) {
  return createWebPushApi({
    verifyIdToken: async (idToken) => {
      if (idToken !== 'valid-test-token') {
        throw Object.assign(new Error('Invalid token'), { code: 'auth/invalid-id-token' });
      }
      return { uid: 'sender_uid' };
    },
    registerSubscription: overrides.registerSubscription ?? (async () => {}),
    unregisterSubscription: overrides.unregisterSubscription ?? (async () => {}),
    unregisterLegacyToken: overrides.unregisterLegacyToken ?? (async () => {}),
    notifyMessage: overrides.notifyMessage ?? (async () => {}),
  });
}

test('push subscription registration requires authentication and validates the endpoint and keys', async () => {
  const registered: Array<{ uid: string; subscription: WebPushSubscription }> = [];
  const api = createTestPushApi({
    registerSubscription: async (uid, subscription) => {
      registered.push({ uid, subscription });
    },
  });

  await withPushApi(api, async (baseUrl) => {
    const unauthenticated = await fetch(`${baseUrl}/api/push/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: validSubscription }),
    });
    assert.equal(unauthenticated.status, 401);

    const invalid = await fetch(`${baseUrl}/api/push/register`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subscription: { ...validSubscription, endpoint: 'http://127.0.0.1/private' },
      }),
    });
    assert.equal(invalid.status, 400);

    const response = await fetch(`${baseUrl}/api/push/register`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ subscription: validSubscription }),
    });
    assert.equal(response.status, 201);
  });

  assert.deepEqual(registered, [
    { uid: 'sender_uid', subscription: normalizedSubscription },
  ]);
});

test('Web Push subscriptions reject non-browser push endpoints', () => {
  assert.equal(isValidWebPushSubscription(validSubscription), true);
  assert.equal(
    isValidWebPushSubscription({
      ...validSubscription,
      endpoint: 'https://fcm.googleapis.com.attacker.example/send/token',
    }),
    false
  );
  assert.equal(
    isValidWebPushSubscription({
      ...validSubscription,
      endpoint: 'http://fcm.googleapis.com/fcm/send/token',
    }),
    false
  );
  assert.equal(
    isValidWebPushSubscription({
      ...validSubscription,
      endpoint: 'https://fcm.googleapis.com/',
    }),
    false
  );
});

test('unregister endpoint removes standard subscriptions and legacy FCM tokens', async () => {
  const removals: Array<{ kind: string; value: unknown }> = [];
  const api = createTestPushApi({
    unregisterSubscription: async (_uid, subscription) => {
      removals.push({ kind: 'subscription', value: subscription });
    },
    unregisterLegacyToken: async (_uid, token) => {
      removals.push({ kind: 'legacy-token', value: token });
    },
  });

  await withPushApi(api, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/push/unregister`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subscription: validSubscription,
        token: 'legacy-fcm-token-value-that-is-long-enough',
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(removals, [
    { kind: 'subscription', value: normalizedSubscription },
    { kind: 'legacy-token', value: 'legacy-fcm-token-value-that-is-long-enough' },
  ]);
});

test('message push endpoint forwards only verified message identifiers, never message text', async () => {
  const notifications: Array<Record<string, string>> = [];
  const api = createTestPushApi({
    notifyMessage: async (params) => {
      notifications.push(params);
    },
  });

  await withPushApi(api, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/push/notify-message`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        conversationId: 'conversation_123',
        messageId: 'message_456',
        plaintext: 'must never be forwarded to push',
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(notifications, [
    {
      senderUid: 'sender_uid',
      conversationId: 'conversation_123',
      messageId: 'message_456',
    },
  ]);
});

test('push dispatch authorization requires the sender to belong to the conversation and own the message', () => {
  const authorizedMessage = {
    senderUid: 'sender_uid',
    conversationId: 'conversation_123',
    participantIds: ['sender_uid', 'recipient_uid'],
    messageSenderId: 'sender_uid',
    messageConversationId: 'conversation_123',
    messageKind: 'voice',
  };
  assert.equal(isAuthorizedWebPushMessage(authorizedMessage), true);
  assert.equal(
    isAuthorizedWebPushMessage({
      ...authorizedMessage,
      participantIds: ['recipient_uid'],
    }),
    false
  );
  assert.equal(
    isAuthorizedWebPushMessage({
      ...authorizedMessage,
      messageSenderId: 'another_user',
    }),
    false
  );
  assert.equal(
    isAuthorizedWebPushMessage({
      ...authorizedMessage,
      messageKind: 'system',
    }),
    false
  );
});
