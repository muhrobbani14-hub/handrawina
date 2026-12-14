import { Capacitor } from '@capacitor/core';

const DEFAULT_NATIVE_API_ORIGIN = 'https://handrawina.vercel.app';

/**
 * Web builds use same-origin API routes. A packaged Capacitor app is served
 * from localhost/capacitor://localhost, so its API requests must target Vercel.
 */
export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const configuredOrigin = import.meta.env.VITE_API_BASE_URL?.trim();
  const origin = configuredOrigin || (Capacitor.isNativePlatform() ? DEFAULT_NATIVE_API_ORIGIN : '');
  return origin ? `${origin.replace(/\/$/, '')}${normalizedPath}` : normalizedPath;
}
