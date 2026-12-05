import { useEffect, useRef, useState } from 'react';
import { Download, KeyRound, Laptop, Plus, QrCode, Smartphone, Trash2, Upload } from 'lucide-react';
import type { PairedDevice } from '../../types/handrawina';
import type { JoinBarcodeMode } from './JoinBarcodeModal';

interface SecurityDevicesWorkspaceProps {
  devices: PairedDevice[];
  onPairDevice: (name: string, platform: PairedDevice['platform']) => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onOpenJoinBarcode: (mode: JoinBarcodeMode) => void;
  onCreateIdentityBackup: () => Promise<{ fileText: string; recoveryKey: string }>;
  onRestoreIdentityBackup: (fileText: string, recoveryKey: string) => Promise<void>;
}

export function SecurityDevicesWorkspace({
  devices,
  onPairDevice,
  onRevokeDevice,
  onOpenJoinBarcode,
  onCreateIdentityBackup,
  onRestoreIdentityBackup,
}: SecurityDevicesWorkspaceProps) {
  const [deviceName, setDeviceName] = useState('');
  const [devicePlatform, setDevicePlatform] = useState<PairedDevice['platform']>('Desktop');
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [backupRecoveryKey, setBackupRecoveryKey] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [backupDownloadUrl, setBackupDownloadUrl] = useState<string | null>(null);
  const [backupFileName, setBackupFileName] = useState('');
  const [restoreFileText, setRestoreFileText] = useState('');
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restoreRecoveryKey, setRestoreRecoveryKey] = useState('');
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(
    () => () => {
      if (backupDownloadUrl) URL.revokeObjectURL(backupDownloadUrl);
    },
    [backupDownloadUrl]
  );

  const handleCreateIdentityBackup = async () => {
    setBackupBusy(true);
    setBackupError(null);
    setBackupMessage(null);
    setBackupRecoveryKey('');
    setBackupDownloadUrl(null);
    setBackupFileName('');
    try {
      const backup = await onCreateIdentityBackup();
      const blob = new Blob([backup.fileText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      setBackupDownloadUrl(url);
      setBackupFileName(`handrawina-e2ee-key-backup-${new Date().toISOString().slice(0, 10)}.json`);
      setBackupRecoveryKey(backup.recoveryKey);
      setBackupMessage('File cadangan terenkripsi siap diunduh. Simpan file dan kode pemulihan secara terpisah.');
    } catch (error) {
      setBackupError(error instanceof Error ? error.message : 'Gagal membuat file cadangan kunci E2EE.');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRestoreIdentityBackup = async (event: React.FormEvent) => {
    event.preventDefault();
    setBackupBusy(true);
    setBackupError(null);
    setBackupMessage(null);
    try {
      if (!restoreFileText) throw new Error('Pilih file cadangan kunci E2EE terlebih dahulu.');
      if (!window.confirm(
        'Pemulihan akan mengganti kunci E2EE lokal yang sedang aktif. Jika ada pesan baru yang dikirim ke kunci saat ini, pesan itu mungkin tidak bisa dibuka setelah kunci diganti. Lanjutkan?'
      )) {
        setBackupBusy(false);
        return;
      }
      await onRestoreIdentityBackup(restoreFileText, restoreRecoveryKey);
      setRestoreFileText('');
      setRestoreFileName('');
      setRestoreRecoveryKey('');
      setBackupRecoveryKey('');
      setBackupDownloadUrl(null);
      setBackupFileName('');
      if (backupFileInputRef.current) backupFileInputRef.current.value = '';
      setBackupMessage('Kunci E2EE berhasil dipulihkan untuk akun ini. Muat ulang halaman jika obrolan belum terbuka.');
    } catch (error) {
      setBackupError(error instanceof Error ? error.message : 'Gagal memulihkan kunci E2EE.');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleCopyRecoveryKey = async () => {
    try {
      await navigator.clipboard.writeText(backupRecoveryKey);
      setBackupMessage('Kode pemulihan disalin. Simpan di tempat yang aman dan terpisah dari file cadangan.');
    } catch {
      setBackupError('Tidak dapat menyalin kode. Pilih dan salin kode secara manual.');
    }
  };

  const handleAddDevice = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = deviceName.trim();
    if (!name) {
      setDeviceError('Masukkan nama perangkat companion.');
      return;
    }

    setDeviceError(null);
    try {
      await onPairDevice(name, devicePlatform);
      setDeviceName('');
    } catch (error) {
      setDeviceError(error instanceof Error ? error.message : 'Gagal menautkan perangkat.');
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-stone-950/42 backdrop-blur-md px-5 sm:px-8 py-8 text-stone-100">
      <div className="max-w-5xl mx-auto space-y-8">
        <header className="pb-5 border-b border-amber-200/15">
          <h1 className="text-2xl font-display font-bold text-amber-50">Perangkat Tertaut</h1>
          <p className="text-sm text-stone-300 mt-1">
            Kelola perangkat yang terdaftar pada akun Handrawina Anda.
          </p>
        </header>

        <section
          aria-label="Manajemen perangkat tertaut"
          className="bg-stone-950/70 backdrop-blur-xl border border-amber-200/15 rounded-lg overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-amber-200/12 bg-stone-950/55 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-amber-50">
                Perangkat ({devices.length})
              </h2>
              <p className="text-xs text-stone-300 mt-0.5">
                Perangkat tersinkron melalui akun cloud Anda.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenJoinBarcode('pair')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-amber-200 bg-amber-400/10 hover:bg-amber-400/20 border border-amber-300/25 rounded-md transition-colors whitespace-nowrap cursor-pointer"
            >
              <QrCode className="w-3.5 h-3.5" aria-hidden="true" />
              QR Pairing
            </button>
          </div>

          <div className="p-5 space-y-5">
            <div className="divide-y divide-amber-200/10 border border-amber-200/15 rounded-md bg-stone-900/50">
              {devices.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-stone-400">
                  Belum ada perangkat tertaut.
                </p>
              ) : (
                devices.map((device) => (
                  <div
                    key={device.deviceId}
                    className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {device.isPrimary ? (
                        <Smartphone className="w-4 h-4 text-amber-300 shrink-0" aria-hidden="true" />
                      ) : (
                        <Laptop className="w-4 h-4 text-stone-400 shrink-0" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-stone-100 truncate">
                          {device.name}
                        </div>
                        <div className="text-xs text-stone-400 font-mono">
                          {device.platform} · {device.lastActive}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className={device.online ? 'text-xs text-[#FDBA74]' : 'text-xs text-stone-400'}>
                        {device.online ? 'Online' : 'Offline'}
                      </span>
                      {!device.isPrimary && (
                        <button
                          type="button"
                          onClick={() => void onRevokeDevice(device.deviceId)}
                          aria-label={`Cabut perangkat ${device.name}`}
                          className="p-1.5 text-stone-400 hover:text-red-300 hover:bg-red-950/60 rounded cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={handleAddDevice} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
              <div className="sm:col-span-2">
                <label htmlFor="pair-dev-name" className="block text-xs font-medium text-stone-300 mb-1">
                  Nama Perangkat
                </label>
                <input
                  id="pair-dev-name"
                  type="text"
                  value={deviceName}
                  onChange={(event) => setDeviceName(event.target.value)}
                  placeholder="Mis. Handrawina Desktop"
                  className="w-full px-3 py-2 text-sm border border-amber-200/20 rounded-md bg-stone-900/80 text-stone-100 placeholder:text-stone-400 focus:outline-none focus:border-amber-400"
                />
              </div>
              <div>
                <label htmlFor="pair-dev-platform" className="block text-xs font-medium text-stone-300 mb-1">
                  Platform
                </label>
                <select
                  id="pair-dev-platform"
                  value={devicePlatform}
                  onChange={(event) => setDevicePlatform(event.target.value as PairedDevice['platform'])}
                  className="w-full px-3 py-2 text-sm border border-amber-200/20 rounded-md bg-stone-900 text-stone-100"
                >
                  <option value="Desktop">Desktop</option>
                  <option value="Web">Web Browser</option>
                  <option value="Android">Android</option>
                  <option value="iOS">iOS</option>
                </select>
              </div>
              <button
                type="submit"
                disabled={devices.length >= 5}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-stone-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 rounded-md h-[38px] cursor-pointer whitespace-nowrap transition-colors"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Tautkan
              </button>
            </form>
            {deviceError && <p className="text-xs text-red-400 font-medium">{deviceError}</p>}
          </div>
        </section>

        <section
          aria-label="Cadangan kunci E2EE"
          className="bg-stone-950/70 backdrop-blur-xl border border-amber-200/15 rounded-lg overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-amber-200/12 bg-stone-950/55">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-amber-300" aria-hidden="true" />
              <h2 className="text-base font-semibold text-amber-50">Cadangan Kunci E2EE</h2>
            </div>
            <p className="text-xs text-stone-300 mt-1">
              Pulihkan akses ke pesan terenkripsi jika data browser atau perangkat lama hilang.
            </p>
          </div>
          <div className="p-5 space-y-5">
            <div className="rounded-md border border-amber-200/15 bg-stone-900/50 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-stone-100">Buat cadangan</h3>
                <p className="text-xs text-stone-400 mt-1">
                  File hanya berisi kunci identitas yang dienkripsi di perangkat. Riwayat pesan dan media tidak disalin ke file ini.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCreateIdentityBackup()}
                disabled={backupBusy}
                className="inline-flex items-center gap-1.5 rounded-md bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300 disabled:cursor-wait disabled:opacity-60"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                {backupBusy ? 'Menyiapkan cadangan...' : 'Unduh Cadangan Kunci'}
              </button>
              {backupDownloadUrl && (
                <a
                  href={backupDownloadUrl}
                  download={backupFileName}
                  className="inline-flex items-center gap-1.5 rounded-md border border-amber-300/40 px-3 py-2 text-xs font-semibold text-amber-100 hover:bg-amber-400/10"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  Unduh file cadangan
                </a>
              )}
              {backupRecoveryKey && (
                <div className="rounded-md border border-amber-300/25 bg-stone-950/70 p-3 space-y-2">
                  <label htmlFor="identity-backup-recovery-key" className="block text-xs font-semibold text-amber-100">
                    Kode pemulihan 64 karakter
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id="identity-backup-recovery-key"
                      type="text"
                      readOnly
                      value={backupRecoveryKey}
                      onFocus={(event) => event.currentTarget.select()}
                      className="min-w-[260px] flex-1 rounded border border-stone-700 bg-black/50 px-2 py-2 font-mono text-xs text-amber-100"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyRecoveryKey()}
                      className="rounded border border-stone-600 px-3 py-2 text-xs text-stone-200 hover:bg-stone-800"
                    >
                      Salin kode
                    </button>
                  </div>
                  <p className="text-xs text-amber-200">
                    Kode ini tidak bisa diganti atau dipulihkan oleh Handrawina. Simpan terpisah dari file unduhan.
                  </p>
                </div>
              )}
            </div>

            <form onSubmit={handleRestoreIdentityBackup} className="rounded-md border border-amber-200/15 bg-stone-900/50 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-stone-100">Pulihkan dari file</h3>
                <p className="text-xs text-stone-400 mt-1">
                  Masuk ke akun Handrawina yang sama, pilih file cadangan, lalu masukkan kode pemulihannya.
                </p>
              </div>
              <input
                ref={backupFileInputRef}
                type="file"
                accept=".json,application/json"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  setBackupError(null);
                  setBackupMessage(null);
                  setRestoreFileText('');
                  setRestoreFileName('');
                  if (!file) return;
                  if (file.size > 50_000) {
                    setBackupError('File terlalu besar. Pilih file cadangan Handrawina yang valid.');
                    event.target.value = '';
                    return;
                  }
                  void file.text().then(setRestoreFileText).catch(() => {
                    setBackupError('File tidak dapat dibaca.');
                  });
                  setRestoreFileName(file.name);
                }}
              />
              <button
                type="button"
                onClick={() => backupFileInputRef.current?.click()}
                disabled={backupBusy}
                className="inline-flex items-center gap-1.5 rounded-md border border-stone-600 px-3 py-2 text-xs text-stone-200 hover:bg-stone-800 disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                {restoreFileName || 'Pilih file cadangan'}
              </button>
              <div>
                <label htmlFor="identity-backup-import-key" className="mb-1 block text-xs font-medium text-stone-300">
                  Kode pemulihan
                </label>
                <input
                  id="identity-backup-import-key"
                  type="password"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={restoreRecoveryKey}
                  onChange={(event) => setRestoreRecoveryKey(event.target.value)}
                  placeholder="64 karakter heksadesimal"
                  maxLength={64}
                  className="w-full rounded-md border border-stone-700 bg-stone-950 px-3 py-2 font-mono text-xs text-stone-100 placeholder:text-stone-500"
                />
              </div>
              <button
                type="submit"
                disabled={backupBusy || !restoreFileText || restoreRecoveryKey.length !== 64}
                className="rounded-md bg-amber-400 px-3 py-2 text-xs font-semibold text-stone-950 hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {backupBusy ? 'Memulihkan kunci...' : 'Pulihkan Kunci E2EE'}
              </button>
            </form>
            {backupError && <p role="alert" className="text-xs text-red-300">{backupError}</p>}
            {backupMessage && <p role="status" aria-live="polite" className="text-xs text-amber-200">{backupMessage}</p>}
          </div>
        </section>

        <p className="text-xs text-stone-400">
          Cadangan ini memulihkan kunci E2EE untuk membuka data terenkripsi yang masih tersimpan. File dan kode pemulihan yang hilang tidak dapat dipulihkan.
        </p>
      </div>
    </div>
  );
}
