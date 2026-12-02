import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test from 'node:test';
import { createLiveKitCallApi } from './liveKitCallApi';

function stringValue(value: string) {
  return { stringValue: value };
}

function stringListValue(values: string[]) {
  return { arrayValue: { values: values.map(stringValue) } };
}

function wrappedCallKey(uid: string) {
  return {
    mapValue: {
      fields: {
        recipientUid: stringValue(uid),
        ephemeralPublicKeyJwk: {
          mapValue: {
            fields: {
              kty: stringValue('EC'),
              crv: stringValue('P-256'),
              x: stringValue('public-key-x'),
              y: stringValue('public-key-y'),
            },
          },
        },
        ivBase64: stringValue('dGVzdC1pdi0xMjM='),
        ciphertextBase64: stringValue('dGVzdC1jaXBoZXJ0ZXh0'),
      },
    },
  };
}

test('LiveKit group token API only issues room tokens to accepted call members', async () => {
  const originalEnvironment = {
    url: process.env.LIVEKIT_URL,
    key: process.env.LIVEKIT_API_KEY,
    secret: process.env.LIVEKIT_API_SECRET,
  };
  process.env.LIVEKIT_URL = 'wss://test.livekit.cloud';
  process.env.LIVEKIT_API_KEY = 'test-api-key';
  process.env.LIVEKIT_API_SECRET = 'test-api-secret';

  const app = express();
  app.use(express.json());
  app.use(
    createLiveKitCallApi({
      verifyIdToken: async (idToken) => ({
        uid: idToken === 'host-token' ? 'host' : 'guest',
        name: 'Test participant',
      }),
      fetch: async (_input, init) => {
        const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '');
        const isHost = token === 'host-token';
        const keyRecipients =
          token === 'missing-recipient-key-token' ? ['host'] : ['host', 'guest'];
        const acceptedUids = isHost
          ? ['host']
          : token === 'accepted-guest-token'
            ? ['host', 'guest']
            : ['host'];
        return new Response(
          JSON.stringify({
            fields: {
              callId: stringValue('call_123'),
              hostUid: stringValue('host'),
              status: stringValue(isHost ? 'creating' : 'active'),
              acceptedUids: stringListValue(acceptedUids),
              ...(token === 'missing-envelope-token'
                ? {}
                : {
                    e2eeKeyEnvelope: {
                      mapValue: {
                        fields: {
                          encryptionVersion: { integerValue: '2' },
                          cipherAlgorithm: stringValue('AES-256-GCM'),
                          cipherProtocol: stringValue('ECDH-ES+A256GCM'),
                          cipherIvBase64: stringValue('dGVzdC1pdi0xMjM='),
                          ciphertextBase64: stringValue('dGVzdC1jaXBoZXJ0ZXh0'),
                          cipherAad: stringValue('handrawina:livekit:call:call_123:key:v1'),
                          keyEnvelopes: {
                            arrayValue: {
                              values: keyRecipients.map(wrappedCallKey),
                            },
                          },
                        },
                      },
                    },
                  }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    })
  );
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = `http://127.0.0.1:${address.port}/api/livekit/token`;

    const hostResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer host-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ callType: 'group', callId: 'call_123' }),
    });
    assert.equal(hostResponse.status, 200);
    const hostPayload = (await hostResponse.json()) as { token: string; url: string };
    assert.equal(hostPayload.url, 'wss://test.livekit.cloud');
    assert.ok(hostPayload.token);

    const unacceptedResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer guest-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ callType: 'group', callId: 'call_123' }),
    });
    assert.equal(unacceptedResponse.status, 403);

    const acceptedResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer accepted-guest-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ callType: 'group', callId: 'call_123' }),
    });
    assert.equal(acceptedResponse.status, 200);

    for (const token of ['missing-envelope-token', 'missing-recipient-key-token']) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ callType: 'group', callId: 'call_123' }),
      });
      assert.equal(response.status, 403);
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (originalEnvironment.url === undefined) delete process.env.LIVEKIT_URL;
    else process.env.LIVEKIT_URL = originalEnvironment.url;
    if (originalEnvironment.key === undefined) delete process.env.LIVEKIT_API_KEY;
    else process.env.LIVEKIT_API_KEY = originalEnvironment.key;
    if (originalEnvironment.secret === undefined) delete process.env.LIVEKIT_API_SECRET;
    else process.env.LIVEKIT_API_SECRET = originalEnvironment.secret;
  }
});
