import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Download,
  QrCode,
  RefreshCw,
  ScanLine,
  Smartphone,
  UserPlus,
  X,
} from 'lucide-react';
import { encodeCode128B, parseHandrawinaJoinInput } from '../../utils/barcodeGenerator';

export type JoinBarcodeMode = 'invite' | 'pair' | 'call';

export interface MintedJoinToken {
  code: string;
  mode: JoinBarcodeMode;
  label: string;
  expiresInSec: number;
  roomId?: string;
  pairingSecret?: string;
}

interface JoinBarcodeModalProps {
  open: boolean;
  initialMode?: JoinBarcodeMode;
  initialCode?: string;
  pairingRole?: 'offer' | 'receive';
  onMintToken: (mode: JoinBarcodeMode) => Promise<MintedJoinToken>;
  onRedeemCode: (params: {
    code: string;
    memberName?: string;
    deviceTransferSecret?: string;
  }) => Promise<{
    ok: boolean;
    mode?: JoinBarcodeMode;
    message: string;
    conversationId?: string;
    callRoomCode?: string;
  }>;
  onClose: () => void;
  onRedeemSuccess: (result: {
    mode: JoinBarcodeMode;
    message: string;
    conversationId?: string;
    callRoomCode?: string;
  }) => void;
}

export function BarcodeVisualCard({
  code,
  deepLinkUrl,
  caption,
}: {
  code: string;
  deepLinkUrl: string;
  caption: string;
}) {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedLink, setCopiedLink] = useState(false);

  const linearBarcode = useMemo(() => encodeCode128B(code), [code]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(deepLinkUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0F172A',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [deepLinkUrl]);

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(deepLinkUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setCopiedLink(false);
    }
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl) return;
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = `handrawina-${code.toLowerCase()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  return (
    <div className="bg-stone-900/75 border border-amber-200/15 rounded-lg p-5 space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 items-center">
        {/* 2D QR Code (ISO/IEC 18004) — crisp white quiet zone for reliable physical scanning */}
        <div className="flex flex-col items-center bg-white border border-amber-200/25 rounded-md p-4 shadow-md">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={`Kode QR Handrawina ${code}`}
              data-testid="handrawina-qr-image"
              className="w-[184px] h-[184px] object-contain"
            />
          ) : (
            <div className="w-[184px] h-[184px] flex items-center justify-center text-xs text-slate-500">
              Membuat QR Code...
            </div>
          )}
          <span className="text-[11px] font-mono text-slate-600 mt-2">
            QR Code 2D · ISO/IEC 18004
          </span>
        </div>

        {/* 1D Linear Barcode (Code-128B) + Action Buttons */}
        <div className="space-y-3">
          <div>
            <div className="text-xs font-medium text-amber-200/75">Kode Gabung Handrawina</div>
            <div
              className="text-lg font-mono font-bold tracking-wider text-stone-100 mt-0.5 tabular-nums"
              data-testid="join-barcode-code"
            >
              {code}
            </div>
            <p className="text-xs text-stone-300 mt-1 leading-relaxed">{caption}</p>
          </div>

          <div className="bg-white border border-amber-200/25 rounded-md p-3">
            <svg
              viewBox={`0 0 ${linearBarcode.totalWidth} 56`}
              className="w-full h-14 block"
              role="img"
              aria-label={`Barcode linear Code-128 ${linearBarcode.encodedText}`}
              data-testid="handrawina-linear-barcode"
            >
              <rect x="0" y="0" width={linearBarcode.totalWidth} height="56" fill="#FFFFFF" />
              {linearBarcode.bars.map((bar, idx) => (
                <rect
                  key={idx}
                  x={bar.x}
                  y="4"
                  width={bar.width}
                  height="48"
                  fill="#0F172A"
                />
              ))}
            </svg>
            <div className="text-center font-mono text-[11px] tracking-widest text-slate-700 mt-1">
              {linearBarcode.encodedText}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyLink}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-stone-200 bg-stone-950/75 border border-stone-700/80 hover:bg-stone-800/85 hover:text-white rounded-md transition-colors cursor-pointer"
            >
              {copiedLink ? (
                <>
                  <Check className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
                  Tautan Tersalin
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  Salin Tautan
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleDownloadQr}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-stone-200 bg-stone-950/75 border border-stone-700/80 hover:bg-stone-800/85 hover:text-white rounded-md transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Unduh QR
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function JoinBarcodeModal({
  open,
  initialMode = 'invite',
  initialCode,
  pairingRole = 'offer',
  onMintToken,
  onRedeemCode,
  onClose,
  onRedeemSuccess,
}: JoinBarcodeModalProps) {
  const [mode, setMode] = useState<JoinBarcodeMode>(initialMode);
  const [token, setToken] = useState<MintedJoinToken | null>(null);
  const [loadingToken, setLoadingToken] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(120);

  // Redeem / scan form
  const [redeemInput, setRedeemInput] = useState('');
  const [joinDisplayName, setJoinDisplayName] = useState('');
  const [deviceTransferSecret, setDeviceTransferSecret] = useState('');
  const [redeemBusy, setRedeemBusy] = useState(false);
  const [redeemFeedback, setRedeemFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Live camera QR scanner state
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerStatus, setScannerStatus] = useState<string | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const tokenRequestIdRef = useRef(0);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setToken(null);
      setRedeemInput(initialCode ?? '');
      setRedeemFeedback(null);
      setScannerOpen(false);
      setScannerStatus(null);
      setDeviceTransferSecret('');
    }
  }, [open, initialMode, initialCode]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const fetchToken = async (targetMode: JoinBarcodeMode) => {
    const requestId = ++tokenRequestIdRef.current;
    setToken(null);
    if (targetMode === 'pair' && pairingRole === 'receive') {
      setLoadingToken(false);
      return;
    }
    setLoadingToken(true);
    try {
      const minted = await onMintToken(targetMode);
      if (requestId !== tokenRequestIdRef.current) return;
      setToken(minted);
      setSecondsLeft(minted.expiresInSec);
    } catch (error) {
      if (requestId !== tokenRequestIdRef.current) return;
      setRedeemFeedback({
        ok: false,
        text: error instanceof Error ? error.message : 'Gagal menerbitkan token QR.',
      });
    } finally {
      if (requestId === tokenRequestIdRef.current) setLoadingToken(false);
    }
  };

  useEffect(() => {
    if (!open || initialCode) return;
    void fetchToken(mode);
  }, [open, mode, initialCode, pairingRole]);

  useEffect(() => {
    if (!open || !token) return;
    const timer = window.setInterval(() => {
      setSecondsLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, token]);

  // Live camera scanner: use the native detector where supported and jsQR as
  // a browser-independent fallback (notably Safari on iOS).
  useEffect(() => {
    if (!open || !scannerOpen) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let scanInterval: number | null = null;
    let scanInProgress = false;

    async function startCameraScanner() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setScannerStatus('Kamera browser tidak tersedia. Tempel kode HND-INV-... atau tautan QR di kolom bawah.');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (videoEl) {
          videoEl.srcObject = stream;
          await videoEl.play().catch(() => {});
        }

        const BarcodeDetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => {
              detect: (source: HTMLVideoElement) => Promise<{ rawValue?: string }[]>;
            };
          }
        ).BarcodeDetector;
        const detector = BarcodeDetectorCtor
          ? new BarcodeDetectorCtor({ formats: ['qr_code', 'code_128'] })
          : null;
        const jsQR = detector ? null : (await import('jsqr')).default;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Pemindai kamera tidak dapat dimulai.');

        setScannerStatus('Arahkan kamera ke QR Handrawina. Pemindaian berlangsung langsung di perangkat ini...');
        scanInterval = window.setInterval(async () => {
          if (cancelled || scanInProgress || !videoEl || videoEl.readyState < 2) return;
          scanInProgress = true;
          try {
            let firstRaw: string | undefined;
            if (detector) {
              const barcodes = await detector.detect(videoEl);
              firstRaw = barcodes[0]?.rawValue;
            } else if (jsQR && context && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
              const scale = Math.min(1, 640 / videoEl.videoWidth);
              canvas.width = Math.max(1, Math.round(videoEl.videoWidth * scale));
              canvas.height = Math.max(1, Math.round(videoEl.videoHeight * scale));
              context.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
              const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
              firstRaw = jsQR(pixels.data, pixels.width, pixels.height, {
                inversionAttempts: 'dontInvert',
              })?.data;
            }
            if (firstRaw) {
              const parsed = parseHandrawinaJoinInput(firstRaw);
              if (parsed.kind !== 'invalid') {
                setScannerOpen(false);
                setRedeemInput(parsed.code);
                if (parsed.kind === 'pair') {
                  setMode('pair');
                  setRedeemFeedback({
                    ok: true,
                    text: 'QR pairing laptop terbaca. Tekan Gabung untuk meninjau dan menyetujui perangkat.',
                  });
                } else {
                  void handleRedeem(parsed.code);
                }
              }
            }
          } catch {
            // Keep scanning
          } finally {
            scanInProgress = false;
          }
        }, 350);
      } catch {
        if (!cancelled) {
          setScannerStatus(
            'Izin kamera ditolak atau kamera tidak terdeteksi. Anda tetap bisa menempel kode atau tautan QR di kolom bawah.'
          );
        }
      }
    }

    void startCameraScanner();
    return () => {
      cancelled = true;
      if (scanInterval) window.clearInterval(scanInterval);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [open, scannerOpen, videoEl]);

  if (!open) return null;

  const queryParam = mode === 'call' ? 'call' : mode === 'pair' ? 'pair' : 'join';
  const deepLinkUrl = token
    ? `${window.location.origin}/?${queryParam}=${encodeURIComponent(token.code)}`
    : window.location.origin;

  const handleRedeem = async (rawCode: string) => {
    const parsed = parseHandrawinaJoinInput(rawCode);
    if (parsed.kind === 'invalid') {
      setRedeemFeedback({
        ok: false,
        text: 'Format kode tidak valid. Gunakan format HND-INV-..., HND-PAIR-..., HND-VID-... atau tautan QR Handrawina.',
      });
      return;
    }

    setRedeemBusy(true);
    setRedeemFeedback(null);
    try {
      const result = await onRedeemCode({
        code: parsed.code,
        memberName: joinDisplayName.trim() || undefined,
        deviceTransferSecret: deviceTransferSecret.trim() || undefined,
      });
      if (!result.ok) {
        setRedeemFeedback({ ok: false, text: result.message });
        return;
      }
      setRedeemFeedback({ ok: true, text: result.message });
      setRedeemInput('');
      setJoinDisplayName('');
      setDeviceTransferSecret('');
      onRedeemSuccess({
        mode: result.mode ?? parsed.kind,
        message: result.message,
        conversationId: result.conversationId,
        callRoomCode: result.callRoomCode,
      });
    } catch (error) {
      setRedeemFeedback({
        ok: false,
        text: error instanceof Error ? error.message : 'Gagal memproses kode QR.',
      });
    } finally {
      setRedeemBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Barcode dan QR Code untuk Bergabung ke Handrawina"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="bg-stone-950/92 backdrop-blur-2xl border border-amber-200/20 rounded-xl shadow-[0_24px_80px_rgba(0,0,0,0.8)] max-w-2xl w-full overflow-hidden my-auto text-stone-100">
        <div className="px-5 py-4 border-b border-amber-200/15 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <QrCode className="w-5 h-5 text-amber-300 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-base font-display font-bold text-stone-100 truncate">
                Barcode &amp; QR Code Gabung Handrawina
              </h2>
              <p className="text-xs text-stone-400 truncate">
                Pindai dari akun Handrawina lain untuk terhubung melalui cloud.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup jendela barcode gabung"
            className="p-2 text-stone-400 hover:text-stone-100 hover:bg-white/5 rounded-md cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* Mode Tabs */}
          {!initialCode && (
            <div
              role="tablist"
              aria-label="Jenis barcode Handrawina"
              className="grid grid-cols-3 gap-1 p-1 bg-stone-900/90 border border-stone-800 rounded-md"
            >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'invite'}
              onClick={() => setMode('invite')}
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded transition-colors cursor-pointer ${
                mode === 'invite'
                  ? 'bg-amber-300/15 text-amber-100 border border-amber-300/30'
                  : 'text-stone-400 border border-transparent hover:text-stone-100'
              }`}
            >
              <UserPlus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">Hubungkan User</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'pair'}
              onClick={() => setMode('pair')}
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded transition-colors cursor-pointer ${
                mode === 'pair'
                  ? 'bg-amber-300/15 text-amber-100 border border-amber-300/30'
                  : 'text-stone-400 border border-transparent hover:text-stone-100'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">Tautkan Perangkat</span>
            </button>
            </div>
          )}

          {mode === 'pair' && pairingRole === 'receive' && (
            <p className="rounded-md border border-amber-300/25 bg-amber-300/10 px-3 py-2 text-xs leading-relaxed text-amber-100">
              Pindai QR yang tampil di laptop baru. Pastikan nama perangkat yang diminta sesuai sebelum menyetujui pairing.
            </p>
          )}

          {/* Live QR + Linear Barcode Display */}
          {token ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-stone-300">
                <span>
                  {token.label}
                </span>
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  <span className="text-stone-400">Berlaku {secondsLeft} dtk</span>
                  <button
                    type="button"
                    disabled={loadingToken}
                    onClick={() => void fetchToken(mode)}
                    className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 hover:underline cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${loadingToken ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    Perbarui
                  </button>
                </div>
              </div>

              <BarcodeVisualCard
                code={token.code}
                deepLinkUrl={deepLinkUrl}
                caption={
                  mode === 'invite'
                    ? 'Minta pengguna lain memindai QR ini (atau buka tautannya) dari akun Handrawina mereka untuk terhubung.'
                    : mode === 'pair'
                    ? 'Alur pairing dimulai dari QR di laptop baru; pindai QR menggunakan HP ini.'
                    : 'Pindai untuk bergabung langsung ke panggilan Video Call WebRTC P2P terenkripsi.'
                }
              />
              {mode === 'pair' && token.pairingSecret && (
                <div className="p-3 rounded-lg bg-amber-300/10 border border-amber-300/25 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-amber-100">
                      Kode transfer perangkat (rahasia)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(token.pairingSecret!).catch(() => {
                          setRedeemFeedback({
                            ok: false,
                            text: 'Gagal menyalin kode transfer. Salin kode yang tampil secara manual.',
                          });
                        });
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-amber-200 hover:text-white cursor-pointer"
                    >
                      <Copy className="w-3 h-3" aria-hidden="true" />
                      Salin
                    </button>
                  </div>
                  <div className="break-all font-mono text-xs text-stone-100 select-all">
                    {token.pairingSecret}
                  </div>
                  <p className="text-[11px] text-stone-300">
                    Masukkan kode ini di perangkat baru setelah memindai QR. Kode tidak disertakan dalam QR.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-xs text-stone-400">
              {mode === 'pair' && pairingRole === 'receive'
                ? 'Siap memindai QR Pairing perangkat lama atau menempel kodenya di bawah.'
                : initialCode
                ? 'Masukkan kode rahasia transfer perangkat untuk memulihkan kunci.'
                : 'Menerbitkan token kriptografi...'}
            </div>
          )}

          {/* Live Camera QR Scanner (Optional Toggle) */}
          {scannerOpen && (
            <div className="p-3.5 rounded-lg bg-[#071329]/90 border border-[#FDBA74]/30 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-amber-100">Pemindai Kamera QR Langsung</span>
                <button
                  type="button"
                  onClick={() => setScannerOpen(false)}
                  className="text-stone-400 hover:text-white cursor-pointer"
                >
                  Tutup Kamera
                </button>
              </div>
              <div className="relative aspect-video bg-black rounded-md overflow-hidden border border-amber-200/20">
                <video
                  ref={setVideoEl}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover"
                />
              </div>
              {scannerStatus && (
                <p className="text-xs text-amber-200/90 leading-relaxed">{scannerStatus}</p>
              )}
            </div>
          )}

          {/* Interactive Join / Scan Code Redemption */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRedeem(redeemInput);
            }}
            className="pt-4 border-t border-amber-200/15 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-stone-100 flex items-center gap-1.5">
                <ScanLine className="w-4 h-4 text-amber-300" aria-hidden="true" />
                Pindai Kamera atau Masukkan Kode QR Rekan
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setScannerOpen((v) => !v)}
                  className="text-xs font-medium text-[#FDBA74] hover:text-amber-200 hover:underline cursor-pointer"
                >
                  {scannerOpen ? 'Tutup Pemindai Kamera' : 'Buka Kamera Pindai QR'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {mode === 'pair' && redeemInput.toUpperCase().includes('HND-PAIR-') && (
                <div className="sm:col-span-3">
                  <label htmlFor="device-transfer-secret" className="block text-xs text-stone-300 mb-1">
                    Kode transfer QR lama
                  </label>
                  <input
                    id="device-transfer-secret"
                    type="password"
                    autoComplete="off"
                    maxLength={64}
                    value={deviceTransferSecret}
                    onChange={(e) => setDeviceTransferSecret(e.target.value)}
                    placeholder="Tempel kode rahasia 64 karakter"
                    className="w-full px-3 py-2 text-xs font-mono bg-stone-900/80 border border-stone-700/80 rounded-md text-stone-100 placeholder:text-stone-500 focus:outline-none focus:border-amber-300/60"
                  />
                </div>
              )}
              <div>
                <label htmlFor="join-member-name" className="sr-only">
                  Nama Anda atau Perangkat
                </label>
                <input
                  id="join-member-name"
                  type="text"
                  value={joinDisplayName}
                  onChange={(e) => setJoinDisplayName(e.target.value)}
                  placeholder={mode === 'pair' ? 'Nama perangkat (opsional)' : 'Catatan / nama (opsional)'}
                  className="w-full px-3 py-2 text-xs bg-stone-900/80 border border-stone-700/80 rounded-md text-stone-100 placeholder:text-stone-500 focus:outline-none focus:border-amber-300/60"
                />
              </div>
              <div className="sm:col-span-2 flex gap-2">
                <label htmlFor="join-code-input" className="sr-only">
                  Kode Barcode atau Tautan QR Handrawina
                </label>
                <input
                  id="join-code-input"
                  type="text"
                  value={redeemInput}
                  onChange={(e) => setRedeemInput(e.target.value)}
                  placeholder="Tempel kode HND-INV-... atau tautan QR"
                  className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-stone-900/80 border border-stone-700/80 rounded-md text-stone-100 placeholder:text-stone-500 focus:outline-none focus:border-amber-300/60"
                />
                <button
                  type="submit"
                  disabled={redeemBusy || !redeemInput.trim()}
                  className="px-4 py-2 text-xs font-semibold text-stone-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 rounded-md whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                >
                  {redeemBusy ? 'Memproses...' : 'Gabung'}
                </button>
              </div>
            </div>

            {redeemFeedback && (
              <div
                data-testid="join-redeem-feedback"
                className={`p-3 rounded-md text-xs border ${
                  redeemFeedback.ok
                    ? 'bg-[#3A2B14]/80 border-[#FDBA74]/40 text-amber-100'
                    : 'bg-red-950/60 border-red-400/35 text-red-200'
                }`}
              >
                {redeemFeedback.text}
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
