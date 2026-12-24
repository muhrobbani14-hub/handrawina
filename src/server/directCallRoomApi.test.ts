import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { createLiveKitCallKeyEnvelope } from '../crypto/liveKitCallKey';
import { createDirectCallRoomApi } from './directCallRoomApi';

const callerUid = 'caller_uid_123';
const peerUid = 'peer_uid_123';

async function createEnvelope(roomCode: string) {
  const callerKey = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const peerKey = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
  const [callerPublicKeyJwk, peerPublicKeyJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', callerKey.publicKey),
    crypto.subtle.exportKey('jwk', peerKey.publicKey),
  ]);
  return (await createLiveKitCallKeyEnvelope(roomCode, [
    { uid: callerUid, publicKeyJwk: callerPublicKeyJwk },
    { uid: peerUid, publicKeyJwk: peerPublicKeyJwk },
  ])).envelope;
}

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(createDirectCallRoomApi({
    verifyToken: async (token) => {
      if (token !== 'valid-token') throw new Error('invalid token');
      return { uid: callerUid, email: '12345678@phone.handrawina.app' };
    },
    createCallRoom: async () => {},
  }));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('direct call room creation requires a Firebase bearer token', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/livekit/direct-call/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 401);
  });
});

test('direct call room creation rejects self calls before writing', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/livekit/direct-call/rooms`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        roomCode: 'HND-VID-1234567890ABCDEF12345678',
        conversationId: 'conversation_123',
        peerUid: 'caller_uid_123',
        hostName: 'Caller',
        mode: 'audio',
        e2eeKeyEnvelope: {},
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Akun tidak dapat menelepon dirinya sendiri.' });
  });
});

test('direct call room creation forwards only a valid two-party E2EE envelope', async () => {
  const roomCode = 'HND-VID-1234567890ABCDEF12345678';
  const e2eeKeyEnvelope = await createEnvelope(roomCode);
  let created = false;
  const app = express();
  app.use(express.json());
  app.use(createDirectCallRoomApi({
    verifyToken: async () => ({ uid: callerUid, email: '12345678@phone.handrawina.app' }),
    createCallRoom: async (caller, request) => {
      created = caller.uid === callerUid && request.peerUid === peerUid;
    },
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/livekit/direct-call/rooms`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        roomCode,
        conversationId: 'conversation_123',
        peerUid,
        hostName: 'Caller',
        mode: 'audio',
        e2eeKeyEnvelope,
      }),
    });
    assert.equal(response.status, 201);
    assert.equal(created, true);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test('direct call room creation rejects malformed E2EE envelope', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/livekit/direct-call/rooms`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        roomCode: 'HND-VID-1234567890ABCDEF12345678',
        conversationId: 'conversation_123',
        peerUid,
        hostName: 'Caller',
        mode: 'audio',
        e2eeKeyEnvelope: {},
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Envelope E2EE panggilan tidak valid.' });
  });
});
