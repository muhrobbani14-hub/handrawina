import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Capacitor } from '@capacitor/core';
import { signInWithCustomToken } from 'firebase/auth';
import { Loader2, QrCode, RefreshCw, ShieldCheck } from 'lucide-react';
import { auth } from '../../firebase';
import { decryptDevicePairingPayload, generateDevicePairingKey } from '../../crypto/devicePairing';
import { apiUrl } from '../../services/apiUrl';
import { restoreIdentityKeyForDevicePairing } from '../../services/handrawinaFirestore';

const PRIVATE_KEY_PREFIX = 'handrawina-device-pair-private:';

interface PairingPayload {
  uid: string;
  customToken: string;
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
  fingerprintHex: string;
}

interface CreateResponse {
  code: string;
  expiresAtMs: number;
  expiresInSec: number;
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error('Server pairing mengirim respons yang tidak dapat dibaca.');
  }
  if (!response.ok) {
    const message = result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
      ? result.error
      : 'Permintaan pairing gagal.';
    throw new Error(message);
  }
  return result as T;
}

function currentPlatform(): 'Android' | 'iOS' | 'Web' | 'Desktop' {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  return /Mobile/i.test(ua) ? 'Web' : 'Desktop';
}

function currentDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /Windows/i.test(ua) ? 'Windows' : /Mac OS|Macintosh/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : 'Laptop';
  const browser = /Edg\//i.test(ua) ? 'Edge' : /Chrome\//i.test(ua) ? 'Chrome' : /Firefox\//i.test(ua) ? 'Firefox' : /Safari\//i.test(ua) ? 'Safari' : 'Browser';
  return `${os} ${browser}`;
}

export function DevicePairingLogin() {
  const [open, setOpen] = useState(() => typeof window !== 'undefined' &&
    !Capacitor.isNativePlatform() &&
    window.matchMedia('(min-width: 1024px)').matches &&
    !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) &&
    navigator.maxTouchPoints <= 1
  );
  const [code, setCode] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [expiresAt, setExpiresAt] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const createInProgressRef = useRef(false);

  const createRequest = useCallback(async () => {
    if (createInProgressRef.current) return;
    createInProgressRef.current = true;
    setBusy(true);
    setError(null);
    setCode('');
    setQrDataUrl('');
    try {
      const keys = await generateDevicePairingKey();
      const response = await readJson<CreateResponse>(
        await fetch(apiUrl('/api/device-pairing/create'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            publicKeyJwk: keys.publicKeyJwk,
            deviceName: currentDeviceName(),
            platform: currentPlatform(),
          }),
        })
      );
      sessionStorage.setItem(`${PRIVATE_KEY_PREFIX}${response.code}`, JSON.stringify(keys.privateKeyJwk));
      const link = `${window.location.origin}/?pair=${encodeURIComponent(response.code)}`;
      const qr = await QRCode.toDataURL(link, { width: 256, margin: 2, errorCorrectionLevel: 'M' });
      setCode(response.code);
      setQrDataUrl(qr);
      setExpiresAt(response.expiresAtMs);
      setSecondsLeft(response.expiresInSec);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'QR pairing tidak dapat dibuat.');
    } finally {
      createInProgressRef.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (open && !code && !busy && !error) void createRequest();
  }, [open, code, busy, error, createRequest]);

  useEffect(() => {
    if (!code || !expiresAt) return;
    const timer = window.setInterval(() => setSecondsLeft(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))), 500);
    return () => window.clearInterval(timer);
  }, [code, expiresAt]);

  useEffect(() => {
    if (!code || secondsLeft <= 0) return;
    let stopped = false;
    let timer: number | undefined;

    const poll = async () => {
      try {
        const status = await readJson<{
          status: string;
          uid?: string;
          envelope?: {
            ephemeralPublicKeyJwk: JsonWebKey;
            ivBase64: string;
            ciphertextBase64: string;
          };
        }>(await fetch(apiUrl(`/api/device-pairing/status/${encodeURIComponent(code)}`), { cache: 'no-store' }));
        if (stopped) return;
        if (status.status === 'completed' && status.uid && status.envelope) {
          const privateKeyValue = sessionStorage.getItem(`${PRIVATE_KEY_PREFIX}${code}`);
          if (!privateKeyValue) throw new Error('Kunci sementara laptop hilang. Buat QR pairing baru.');
          const payload = await decryptDevicePairingPayload<PairingPayload>({
            privateKeyJwk: JSON.parse(privateKeyValue) as JsonWebKey,
            peerPublicKeyJwk: status.envelope.ephemeralPublicKeyJwk,
            code,
            ivBase64: status.envelope.ivBase64,
            ciphertextBase64: status.envelope.ciphertextBase64,
          });
          if (payload.uid !== status.uid || !payload.customToken) {
            throw new Error('Data pairing tidak cocok dengan akun yang menyetujui.');
          }
          await restoreIdentityKeyForDevicePairing(payload.uid, payload);
          await signInWithCustomToken(auth, payload.customToken);
          sessionStorage.removeItem(`${PRIVATE_KEY_PREFIX}${code}`);
          return;
        }
        timer = window.setTimeout(() => void poll(), 1500);
      } catch (cause) {
        if (stopped) return;
        setError(cause instanceof Error ? cause.message : 'Pairing gagal diselesaikan.');
      }
    };

    void poll();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [code, expiresAt]);

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-amber-200/25 bg-amber-300/10 px-3 py-2.5 text-sm font-semibold text-amber-100 hover:bg-amber-300/15">
        <QrCode className="h-4 w-4" aria-hidden="true" /> Tautkan akun dengan QR dari HP
      </button>
    );
  }

  return (
    <section className="rounded-xl border border-amber-200/25 bg-[#102A54]/70 p-4 space-y-3" aria-label="Pairing perangkat dengan QR">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-amber-50">Tautkan laptop dengan QR</h3>
          <p className="mt-1 text-xs leading-relaxed text-stone-300">Buka Handrawina di HP yang sudah login, pindai QR ini dari menu Keamanan, lalu setujui perangkat.</p>
        </div>
        <ShieldCheck className="h-5 w-5 shrink-0 text-amber-300" aria-hidden="true" />
      </div>
      <div className="flex min-h-44 flex-col items-center justify-center gap-2 rounded-lg bg-white p-3">
        {busy && <Loader2 className="h-7 w-7 animate-spin text-amber-600" aria-label="Membuat QR" />}
        {!busy && qrDataUrl && secondsLeft > 0 && <img src={qrDataUrl} alt="QR pairing perangkat Handrawina" className="h-40 w-40" />}
        {!busy && (!qrDataUrl || secondsLeft <= 0) && <p className="text-center text-xs text-stone-600">{error ? 'QR tidak tersedia.' : 'QR sudah kedaluwarsa.'}</p>}
      </div>
      {code && secondsLeft > 0 && <p className="text-center text-xs text-amber-100">Menunggu persetujuan HP · {secondsLeft} detik</p>}
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {(!code || secondsLeft <= 0 || error) && (
        <button type="button" disabled={busy} onClick={() => { setError(null); void createRequest(); }} className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-amber-400 px-3 py-2 text-sm font-semibold text-stone-950 disabled:opacity-60">
          <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" /> Buat QR baru
        </button>
      )}
      <p className="text-[11px] leading-relaxed text-stone-400">QR hanya berlaku 2 menit dan dapat dipakai sekali. Kunci akun dikirim dengan enkripsi ujung-ke-ujung ke laptop ini.</p>
    </section>
  );
}
