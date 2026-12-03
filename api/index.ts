import express from 'express';
import { createAkuAiApi } from '../src/server/akuAiApi.ts';
import { createMeteredGroupCallApi } from '../src/server/meteredGroupCallApi.ts';
import { createLiveKitCallApi } from '../src/server/liveKitCallApi.ts';
import { createTurnCredentialsApi } from '../src/server/turnCredentialsApi.ts';
import { createWebPushApi } from '../src/server/webPushApi.ts';

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(createAkuAiApi());
app.use(createLiveKitCallApi());
app.use(createMeteredGroupCallApi());
app.use(createTurnCredentialsApi());
app.use(createWebPushApi());

export default app;
