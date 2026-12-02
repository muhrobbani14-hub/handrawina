import {
  MERMAID_DIAGRAMS,
  SYSTEM_TARGETS,
  TECH_STACK_MATRIX,
  type SectionId,
} from '../data/tddContent';
import { MermaidDiagram } from './MermaidDiagram';
import { HandshakeSimulator } from './HandshakeSimulator';
import { GroupScaleCalculator } from './GroupScaleCalculator';
import { DatabaseSchemaExplorer } from './DatabaseSchemaExplorer';

function OverviewSection() {
  return (
    <div className="space-y-8">
      <div className="p-4 rounded-lg border border-amber-300/50 bg-amber-50 text-sm text-amber-950 leading-relaxed">
        Halaman ini memuat rancangan arsitektur, bukan bukti bahwa seluruh rancangan sudah berjalan di aplikasi.
        Implementasi saat ini mengenkripsi pesan dan status baru di perangkat; panggilan grup Metered belum E2EE.
      </div>
      <div className="prose-block space-y-4 text-[15px] leading-relaxed text-slate-700 max-w-3xl">
        <p>
          Dokumen ini menjabarkan rancangan arsitektur teknis target untuk <strong className="text-slate-900">Handrawina</strong>, bukan deskripsi lengkap sistem produksi yang aktif.
        </p>
        <p>
          Server Firebase masih menyimpan metadata komunikasi. Isi pesan dan status baru dienkripsi oleh aplikasi sebelum ditulis; riwayat pra-E2EE dipertahankan. Verifikasi identitas, pemindahan kunci antarperangkat, dan enkripsi media panggilan grup masih memiliki batasan yang dijelaskan di bagian keamanan.
        </p>
      </div>

      {/* Quantitative system targets */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {SYSTEM_TARGETS.map((item) => (
          <div
            key={item.label}
            className="p-4 bg-white border border-slate-200 rounded-lg"
          >
            <div className="text-xs font-medium text-slate-500">{item.label}</div>
            <div className="text-xl font-display font-bold font-mono tabular-nums text-slate-900 mt-1.5">
              {item.value}
            </div>
            <p className="text-xs text-slate-600 mt-2 leading-relaxed">{item.detail}</p>
          </div>
        ))}
      </div>

      <MermaidDiagram
        diagramKey="global-arch"
        title="Diagram 1 — Arsitektur Sistem Global & Isolasi Jalur Consumer vs Business"
        caption="Pemisahan penuh antara Edge Gateway stateful untuk klien konsumen, API Gateway stateless untuk platform Business, klaster SFU/TURN, dan HSM Backup Vault."
        code={MERMAID_DIAGRAMS.globalArchitecture}
      />

      {/* Technology stack decision table */}
      <div className="pt-4 border-t border-slate-200">
        <h3 className="text-lg font-semibold text-slate-900 mb-1">
          Keputusan Arsitektur & Matriks Teknologi
        </h3>
        <p className="text-sm text-slate-600 mb-4">
          Pemilihan runtime dan mesin penyimpanan disesuaikan dengan karakteristik beban kerja (I/O concurrency, konsistensi ACID, dan zero-retention throughput).
        </p>
        <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600">
                <th className="py-3 px-4 font-semibold">Lapisan Sistem</th>
                <th className="py-3 px-4 font-semibold">Teknologi Pilihan</th>
                <th className="py-3 px-4 font-semibold">Rasional Teknis</th>
                <th className="py-3 px-4 font-semibold">Trade-Off & Mitigasi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {TECH_STACK_MATRIX.map((row) => (
                <tr key={row.layer} className="hover:bg-slate-50/60 transition-colors">
                  <td className="py-3.5 px-4 font-medium text-slate-900 whitespace-nowrap">
                    {row.layer}
                  </td>
                  <td className="py-3.5 px-4 font-mono text-teal-900 font-medium whitespace-nowrap">
                    {row.technology}
                  </td>
                  <td className="py-3.5 px-4 text-slate-700 leading-relaxed min-w-[240px]">
                    {row.rationale}
                  </td>
                  <td className="py-3.5 px-4 text-slate-600 leading-relaxed min-w-[200px]">
                    {row.tradeoff}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function E2eeSection() {
  return (
    <div className="space-y-8">
      <div className="space-y-4 text-[15px] leading-relaxed text-slate-700 max-w-3xl">
        <p>
          Implementasi pesan dan status baru menggunakan Web Crypto: ECDH P-256 ephemeral per penerima, HKDF-SHA256, dan AES-256-GCM. Kunci konten acak dibungkus untuk tiap anggota; payload teks tidak disimpan sebagai plaintext.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">Pesan baru</div>
          <h3 className="text-base font-semibold text-slate-900">Enkripsi per penerima</h3>
          <p className="text-sm text-slate-600 leading-relaxed">
            Isi pesan dan metadata seperti label media dibungkus dalam ciphertext. Pratinjau percakapan disamarkan menjadi teks generik.
          </p>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">Riwayat lama</div>
          <h3 className="text-base font-semibold text-slate-900">Dipertahankan</h3>
          <p className="text-sm text-slate-600 leading-relaxed">
            Pesan dan status pra-E2EE tidak dihapus; antarmuka menandainya. Sebagian konten lama masih tersimpan sebagai plaintext di Firestore.
          </p>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">Batasan penting</div>
          <h3 className="text-base font-semibold text-slate-900">Belum Signal Protocol</h3>
          <p className="text-sm text-slate-600 leading-relaxed">
            Tidak ada Double Ratchet atau jaminan forward secrecy; pemindahan kunci antarperangkat melalui QR juga belum tersedia.
          </p>
        </div>
      </div>

      <div className="pt-4 border-t border-slate-200">
        <h3 className="text-lg font-semibold text-slate-900 mb-3">Cakupan enkripsi yang aktif</h3>
        <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600">
                <th className="py-3 px-4 font-semibold">Fitur</th>
                <th className="py-3 px-4 font-semibold">Status</th>
                <th className="py-3 px-4 font-semibold">Catatan</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Pesan langsung & grup baru</td>
                <td className="py-3 px-4 font-mono text-slate-700">Dienkripsi di klien</td>
                <td className="py-3 px-4 text-slate-600">Kunci ECDH per penerima; metadata komunikasi tetap terlihat.</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Status baru</td>
                <td className="py-3 px-4 font-mono text-slate-700">Dienkripsi ke penerima</td>
                <td className="py-3 px-4 text-slate-600">Visibilitas ditentukan oleh audiens status.</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Panggilan 1-on-1</td>
                <td className="py-3 px-4 font-mono text-slate-700">DTLS-SRTP transport</td>
                <td className="py-3 px-4 text-slate-600">Media terlindungi saat transit; signaling dan metadata tidak E2EE.</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Panggilan Grup</td>
                <td className="py-3 px-4 font-mono text-slate-700">Belum E2EE</td>
                <td className="py-3 px-4 text-slate-600">SDK Metered yang digunakan tidak mendokumentasikan API enkripsi frame E2EE.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function GroupMultiDeviceSection() {
  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <div className="text-xs font-mono text-teal-800 font-medium">
            Skalabilitas Grup · Maks 1.500 Peserta
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Protokol Sender Keys & Rotasi Otomatis
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Mengenkripsi pesan secara pairwise kepada 1.500 peserta (masing-masing rata-rata 2 perangkat = 2.999 sesi) akan memaksa perangkat seluler melakukan 2.999 operasi enkripsi dan mengunggah megabyte data untuk satu teks pendek.
          </p>
          <ul className="space-y-2 text-sm text-slate-700 list-disc pl-5">
            <li>
              <strong>Distribusi SKDM (Sekali di Awal):</strong> Pengirim membuat <em>Sender Key</em> (32-byte Chain Key + Ed25519 Signing Key) lalu mengirimnya secara aman via sesi Signal 1-on-1 ke seluruh perangkat anggota.
            </li>
            <li>
              <strong>Enkripsi Pesan O(1):</strong> Setiap pesan grup hanya dienkripsi <strong>1 kali</strong> oleh pengirim dan ditandatangani dengan Signing Key; server melakukan <em>fan-out</em> ciphertext identik ke seluruh perangkat anggota.
            </li>
            <li>
              <strong>Eviksi & Epoch Guard:</strong> Saat ada anggota keluar atau dikeluarkan, server menaikkan <code className="text-xs font-mono bg-slate-100 px-1 py-0.5 rounded">epoch_version</code> dan menolak pesan dengan epoch lama. Pengirim otomatis memusnahkan Sender Key lama dan mendistribusikan kunci baru hanya ke anggota tersisa.
            </li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <div className="text-xs font-mono text-teal-800 font-medium">
            Arsitektur Multi-Device · Independen Tanpa Ponsel Online
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Identitas Perangkat Independen & ADV Signed Device List
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Berbeda dari arsitektur proxy lama yang bergantung pada ponsel utama, setiap perangkat companion (Desktop, Web, Tablet — maks 4 companion) memiliki <strong>Device Identity Key</strong> sendiri yang disimpan di Keychain/IndexedDB lokal dan tidak pernah diekspor.
          </p>
          <ul className="space-y-2 text-sm text-slate-700 list-disc pl-5">
            <li>
              <strong>Account Device Verification (ADV):</strong> Saat menautkan perangkat via QR code, ponsel utama menandatangani daftar kunci publik seluruh perangkat aktif menggunakan <code className="text-xs font-mono bg-slate-100 px-1 py-0.5 rounded">IK_Primary</code>. Pengirim lain memverifikasi tanda tangan ini agar server tidak bisa menyisipkan perangkat penyadap gelap.
            </li>
            <li>
              <strong>Client-Side Fan-Out & Self-Sync:</strong> Pengirim mengenkripsi pesan 1-on-1 untuk setiap perangkat aktif milik penerima sekaligus ke perangkat companion miliknya sendiri.
            </li>
            <li>
              <strong>Initial History Sync:</strong> Ponsel utama membungkus riwayat obrolan terbaru ke dalam blob terenkripsi sementara (kunci sekali pakai dari sesi QR), mengunggah ke S3 (TTL 24 jam), lalu menghapusnya segera setelah companion selesai sinkronisasi.
            </li>
          </ul>
        </div>
      </div>

      <GroupScaleCalculator />

      <MermaidDiagram
        diagramKey="sender-keys-md"
        title="Diagram 3 — Mekanisme Sender Keys (1.500 Peserta) & Multi-Device Fan-Out"
        caption="Pemisahan jalur distribusi SKDM pairwise dengan jalur pesan reguler O(1) yang langsung di-fan-out server ke seluruh perangkat companion penerima dan pengirim."
        code={MERMAID_DIAGRAMS.senderKeysMultiDevice}
      />

      <HandshakeSimulator defaultScenario="sender-keys" />
    </div>
  );
}

function RealtimeWebrtcSection() {
  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <div className="text-xs font-mono text-teal-800 font-medium">
            Messaging Core · Rust Edge + Erlang/Elixir BEAM
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Protokol Biner Berlatensi Rendah & Delivery Receipts
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Untuk menekan latensi P99 di bawah 45 ms pada jutaan koneksi serentak, lapisan transport menggunakan <strong className="text-slate-900">Noise_XX + Binary XMPP/Protobuf kustom</strong> di atas WebSockets/TLS 1.3 (dan fallback QUIC/HTTP3 pada jaringan seluler tidak stabil).
          </p>
          <ul className="space-y-2 text-sm text-slate-700 list-disc pl-5">
            <li>
              <strong>1 Aktor BEAM = 1 Sesi Perangkat:</strong> Setiap perangkat yang terhubung direpresentasikan sebagai proses aktor Erlang/Elixir (~2 KB RAM) yang mendaftarkan lokasi node-nya ke Redis Cluster (<code className="text-xs font-mono">sess:device_id</code>).
            </li>
            <li>
              <strong>Siklus Status Pesan:</strong> <em>Sent</em> (ACK dari BEAM setelah masuk mailbox penerima atau tertulis di ScyllaDB), <em>Delivered</em> (stanza ACK dari perangkat penerima, memicu penghapusan ciphertext di ScyllaDB), <em>Read</em> (stanza opsional sesuai preferensi privasi), dan <em>Typing</em> (ephemeral pub-sub via Redis TTL 5 detik tanpa disk I/O).
            </li>
            <li>
              <strong>Pesan Suara (Voice Notes):</strong> Direkam dalam codec Opus (16–24 kbps), dienkripsi secara <em>chunked streaming</em> AES-256-GCM saat perekaman berlangsung agar unggahan selesai hampir seketika ketika tombol lepas ditekan.
            </li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-3">
          <div className="text-xs font-mono text-teal-800 font-medium">
            Status aktual · WebRTC P2P & Metered SFU
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Panggilan grup belum E2EE
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Panggilan 1-on-1 menggunakan WebRTC DTLS-SRTP. Panggilan grup memakai Metered SFU; dokumentasi SDK yang tersedia tidak menunjukkan API untuk enkripsi frame E2EE.
          </p>
          <ul className="space-y-2 text-sm text-slate-700 list-disc pl-5">
            <li>
              <strong>Signaling P2P:</strong> Offer, answer, dan ICE disimpan di Firestore; metadata ini bukan E2EE.
            </li>
            <li>
              <strong>Panggilan grup:</strong> Jangan menganggap media terlindungi E2EE dari penyedia SFU; diperlukan dukungan frame encryption atau penggantian provider.
            </li>
          </ul>
        </div>
      </div>

      <MermaidDiagram
        diagramKey="realtime-webrtc"
        title="Diagram 4 — Rancangan Signaling Panggilan dan Batasan Enkripsi Grup"
        caption="Diagram ini merupakan rancangan; panggilan grup Metered saat ini belum menerapkan SFrame E2EE."
        code={MERMAID_DIAGRAMS.realtimeWebrtc}
      />

      {/* Delivery & Latency breakdown table */}
      <div className="pt-4 border-t border-slate-200">
        <h3 className="text-lg font-semibold text-slate-900 mb-3">
          Mekanisme Status Real-Time & Jaminan Pengiriman
        </h3>
        <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600">
                <th className="py-3 px-4 font-semibold">Event / Stanza</th>
                <th className="py-3 px-4 font-semibold">Persistensi Server</th>
                <th className="py-3 px-4 font-semibold">Jalur Pemrosesan</th>
                <th className="py-3 px-4 font-semibold">Perilaku Saat Penerima Offline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Pesan Teks / Media Pointer</td>
                <td className="py-3 px-4 font-mono text-slate-700">ScyllaDB (Hapus pasca ACK)</td>
                <td className="py-3 px-4 text-slate-700">BEAM Actor -&gt; Redis Lookup -&gt; Direct Push</td>
                <td className="py-3 px-4 text-slate-600">Antre di ScyllaDB (TTL 30d) + kirim Wakeup APNs/FCM</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Status Sent / Delivered / Read</td>
                <td className="py-3 px-4 font-mono text-slate-700">ScyllaDB Receipt Queue (7d)</td>
                <td className="py-3 px-4 text-slate-700">Batch Stanza ACK teragregasi (anti-flood)</td>
                <td className="py-3 px-4 text-slate-600">Disimpan ringkas per message_id sampai pengirim online</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Indikator Mengetik / Merekam</td>
                <td className="py-3 px-4 font-mono text-slate-700">None (Redis TTL 5s)</td>
                <td className="py-3 px-4 text-slate-700">Fire-and-forget Pub/Sub in-memory</td>
                <td className="py-3 px-4 text-slate-600">Dibuang langsung (tidak pernah disimpan)</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">VoIP Call Offer</td>
                <td className="py-3 px-4 font-mono text-slate-700">None (TTL 45s)</td>
                <td className="py-3 px-4 text-slate-700">High-Priority Call Signaling + VoIP PushKit</td>
                <td className="py-3 px-4 text-slate-600">Bangunkan app via PushKit; ubah jadi Missed Call setelah 45s</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function AccountBusinessSection() {
  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">
            01 · Migrasi Nomor Telepon
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Zero-Loss Number Migration
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Seluruh keanggotaan grup, kunci perangkat, dan cadangan ditambatkan pada <code className="text-xs font-mono bg-slate-100 px-1 rounded">account_id</code> (UUID internal), bukan nomor telepon.
          </p>
          <ul className="space-y-1.5 text-xs text-slate-600 list-disc pl-4 leading-relaxed">
            <li>Verifikasi kepemilikan ganda via OTP nomor lama + nomor baru (atau sesi terautentikasi ponsel utama).</li>
            <li>Klien menandatangani payload migrasi dengan <code className="font-mono">IK_Primary</code> agar server dapat memverifikasi keabsahan kriptografi.</li>
            <li>Pembaruan atomik kolom <code className="font-mono">phone_hash</code> di CockroachDB; seluruh keanggotaan grup tetap utuh tanpa keluar-masuk ulang.</li>
            <li>Event pembaruan perutean otomatis disiarkan ke kontak aktif agar sesi Signal berlanjut mulus tanpa kehilangan riwayat obrolan lokal.</li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">
            02 · Cloud Backup E2EE (HSM)
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            HSM Backup Key Vault (OPAQUE)
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Cadangan database lokal dienkripsi klien dengan <strong>256-bit Root Key</strong> (<code className="text-xs font-mono">AES-256-GCM</code>) sebelum diunggah ke Object Storage S3.
          </p>
          <ul className="space-y-1.5 text-xs text-slate-600 list-disc pl-4 leading-relaxed">
            <li>Opsi A: Pengguna menyimpan kunci pemulihan 64-digit heksadesimal secara manual (tanpa menyentuh HSM).</li>
            <li>Opsi B: Pengguna memilih kata sandi yang diproses melalui protokol <strong>OPAQUE (PAKE)</strong> bersama klaster HSM FIPS 140-3.</li>
            <li>HSM tidak pernah melihat kata sandi mentah maupun Root Key mentah, namun menegakkan batas keras <strong>maksimal 5 percobaan salah</strong> di level perangkat keras sebelum menghapus slot permanen.</li>
          </ul>
        </div>

        <div className="p-5 bg-white border border-slate-200 rounded-lg space-y-2.5">
          <div className="text-xs font-mono text-teal-800 font-medium">
            03 · Isolasi Platform Business
          </div>
          <h3 className="text-base font-semibold text-slate-900">
            Consumer vs Business API Plane
          </h3>
          <p className="text-sm text-slate-700 leading-relaxed">
            Lalu lintas API komersial dipisahkan total ke domain <code className="text-xs font-mono bg-slate-100 px-1 rounded">api.business.*</code> agar lonjakan kampanye bisnis tidak mengganggu latensi pesan konsumen.
          </p>
          <ul className="space-y-1.5 text-xs text-slate-600 list-disc pl-4 leading-relaxed">
            <li><strong>Katalog Produk & Label:</strong> Disimpan dalam partisi tenant bisnis dengan CDN media terpisah serta indeks SKU cepat.</li>
            <li><strong>Balasan Otomatis:</strong> Mesin aturan berbasis event (jam operasional, kata kunci, pesan selamat datang) dieksekusi oleh Business Core sebelum diteruskan ke E2EE Cloud/On-Prem Bridge.</li>
            <li><strong>Webhook Reliable Delivery:</strong> Antrean Kafka + Worker pool mengirim callback HTTPS bertanda tangan <code className="font-mono">X-Signature-256 (HMAC-SHA256)</code>, <em>exponential backoff</em>, <em>circuit breaker</em>, dan Dead-Letter Queue.</li>
          </ul>
        </div>
      </div>

      <MermaidDiagram
        diagramKey="account-hsm-business"
        title="Diagram 5 — Skema Migrasi Nomor, Arsitektur HSM Cloud Backup, & Isolasi Business API"
        caption="Alur lintas domain yang menjaga keamanan kriptografi identitas pengguna sambil menyediakan integrasi enterprise yang andal."
        code={MERMAID_DIAGRAMS.accountHsmBusiness}
      />

      <HandshakeSimulator defaultScenario="hsm-backup" />

      {/* Consumer vs Business API comparison table */}
      <div className="pt-4 border-t border-slate-200">
        <h3 className="text-lg font-semibold text-slate-900 mb-3">
          Pemisahan Jalur API: Konsumen Reguler vs Platform Business
        </h3>
        <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-slate-600">
                <th className="py-3 px-4 font-semibold">Dimensi Arsitektur</th>
                <th className="py-3 px-4 font-semibold">Jalur Konsumen Reguler</th>
                <th className="py-3 px-4 font-semibold">Jalur Platform Business API</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Endpoint & Protokol</td>
                <td className="py-3 px-4 font-mono text-slate-700">edge.handrawina.net · Stateful WS/Noise_XX Binary</td>
                <td className="py-3 px-4 font-mono text-teal-900">api.business.handrawina.net · Stateless REST / GraphQL</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Autentikasi</td>
                <td className="py-3 px-4 text-slate-700">Kunci Perangkat Kurva X25519 + ADV Signature</td>
                <td className="py-3 px-4 text-slate-700">OAuth 2.0 Scoped Token + mTLS Client Certificate</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Rate Limiting & Isolasi</td>
                <td className="py-3 px-4 text-slate-700">Anti-spam adaptif berbasis reputasi akun</td>
                <td className="py-3 px-4 text-slate-700">Token bucket per-tenant (250–1.000 RPS), pool worker terpisah</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Integrasi Eksternal</td>
                <td className="py-3 px-4 text-slate-700">Tidak ada (tertutup demi privasi penuh)</td>
                <td className="py-3 px-4 text-slate-700">Webhook Outbound (Kafka + HMAC-SHA256 + Retry DLQ)</td>
              </tr>
              <tr>
                <td className="py-3 px-4 font-medium text-slate-900">Batasan Enkripsi E2EE</td>
                <td className="py-3 px-4 text-slate-700">100% E2EE di perangkat fisik pengguna</td>
                <td className="py-3 px-4 text-slate-700">E2EE penuh hingga titik terminasi Enclave / On-Premises API milik tenant bisnis (diberi label transparan di UI pelanggan)</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function DatabaseSection() {
  return (
    <div className="space-y-8">
      <div className="space-y-3 text-[15px] leading-relaxed text-slate-700 max-w-3xl">
        <p>
          Tidak ada satu mesin database pun yang optimal untuk seluruh pola akses aplikasi perpesanan skala miliaran pesan per hari. Handrawina memisahkan beban kerja menjadi empat lapisan penyimpanan spesialis: <strong className="text-slate-900">CockroachDB/PostgreSQL</strong> (konsistensi kuat untuk identitas & bisnis), <strong className="text-slate-900">ScyllaDB</strong> (antrean tulis berthroughput tinggi untuk ciphertext offline), <strong className="text-slate-900">Redis Cluster</strong> (routing sesi & kehadiran ephemeral), dan <strong className="text-slate-900">Object Storage S3</strong> (blob media & backup terenkripsi).
        </p>
      </div>

      <MermaidDiagram
        diagramKey="database-erd"
        title="Diagram 6 — Entity Relationship Diagram (ERD) Skema Database Utama"
        caption="Relasi inti antara akun terdekople, perangkat tertaut multi-device, kolam prekeys, keanggotaan grup hingga 1.500 peserta, brankas HSM backup, dan domain Business."
        code={MERMAID_DIAGRAMS.databaseErd}
      />

      <DatabaseSchemaExplorer />
    </div>
  );
}

export function ActiveTddSection({ sectionId }: { sectionId: SectionId }) {
  switch (sectionId) {
    case 'overview':
      return <OverviewSection />;
    case 'e2ee':
      return <E2eeSection />;
    case 'group-multidevice':
      return <GroupMultiDeviceSection />;
    case 'realtime-webrtc':
      return <RealtimeWebrtcSection />;
    case 'account-business':
      return <AccountBusinessSection />;
    case 'database':
      return <DatabaseSection />;
    default:
      return <OverviewSection />;
  }
}
