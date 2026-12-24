import express from 'express';
import { nativeAppCors } from '../src/server/cors.ts';
import { createAkuAiApi } from '../src/server/akuAiApi.ts';
import { createMeteredGroupCallApi } from '../src/server/meteredGroupCallApi.ts';
import { createLiveKitCallApi } from '../src/server/liveKitCallApi.ts';
import { createDirectCallRoomApi } from '../src/server/directCallRoomApi.ts';
import { createTurnCredentialsApi } from '../src/server/turnCredentialsApi.ts';
import { createWebPushApi } from '../src/server/webPushApi.ts';
import { createDevicePairingApi } from '../src/server/devicePairingApi.ts';

const app = express();
app.use(nativeAppCors);
app.use(express.json({ limit: '4mb' }));
app.use(createDevicePairingApi());
app.use(createAkuAiApi());
app.use(createLiveKitCallApi());
app.use(createDirectCallRoomApi());
app.use(createMeteredGroupCallApi());
app.use(createTurnCredentialsApi());
app.use(createWebPushApi());

export default app;
