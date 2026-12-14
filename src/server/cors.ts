import type { RequestHandler } from 'express';

const BUILT_IN_ALLOWED_ORIGINS = new Set([
  'https://localhost', // Capacitor Android default origin
  'capacitor://localhost', // Capacitor iOS default origin
]);

function getAllowedOrigins(): Set<string> {
  const configuredOrigins = (process.env.CAPACITOR_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return new Set([...BUILT_IN_ALLOWED_ORIGINS, ...configuredOrigins]);
}

/** CORS for the native WebView only; browser web requests remain same-origin. */
export const nativeAppCors: RequestHandler = (req, res, next) => {
  const origin = req.get('Origin');
  if (origin && getAllowedOrigins().has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  if (req.method === 'OPTIONS') {
    res.status(origin && getAllowedOrigins().has(origin) ? 204 : 403).end();
    return;
  }
  next();
};
