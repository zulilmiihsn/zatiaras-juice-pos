# ZatiarasPOS — Developer Guide

Panduan teknis untuk mengubah kode ZatiarasPOS dengan aman: domain, struktur,
alur kritis, konvensi, dan cara menguji. Prosedur produksi ada di
[docs/OPERATOR-RUNBOOK.md](docs/OPERATOR-RUNBOOK.md); keputusan arsitektur di
[docs/adr/](docs/adr/).

## 1. Istilah domain

| Istilah                 | Arti                                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cabang (`cabang_id`)    | `samarinda`, `balikpapan`, `berau`. Semua data diisolasi per cabang.                                                                                                                                                    |
| Shard D1                | Satu database per grup: `DB_SAMARINDA_GROUP` (samarinda), `DB_BALIKPAPAN_GROUP` (balikpapan), `DB_BERAU_GROUP`.                                                                                                         |
| Sesi toko (`sesi_toko`) | Shift buka–tutup toko dengan modal awal. Kasir hanya boleh berjualan saat ada sesi aktif.                                                                                                                               |
| Buku kas (`buku_kas`)   | Ledger kas: satu baris per transaksi POS (`sumber = 'pos'`) atau catatan manual (`sumber = 'catat'`).                                                                                                                   |
| `transaksi_kasir`       | Baris item per transaksi POS (snapshot nama, harga, tambahan, HPP).                                                                                                                                                     |
| Bahan, resep, HPP       | Bahan baku; resep per produk per porsi (`reguler`/`jumbo`); HPP = biaya per satuan efektif (4 desimal).                                                                                                                 |
| Kebijakan stok          | Per cabang `tracked` atau `ignored`. Mode `ignored` tidak mengurangi stok, tetapi HPP tetap dihitung.                                                                                                                   |
| Nomor harian            | Nomor pesanan `001+` per cabang per tanggal WITA, dialokasi atomik saat commit di server.                                                                                                                               |
| Idempotency key         | Kunci unik `(cabang_id, idempotency_key)`: satu transaksi POS dicatat tepat sekali.                                                                                                                                     |
| Receipt snapshot        | `buku_kas.receipt_snapshot`, dibuat sekali saat commit; cetak ulang tidak berubah walau katalog diedit.                                                                                                                 |
| Rendering struk         | `receiptLayout` memiliki satu layout; `receiptRaster` membuat PNG dan bitmap monokrom yang sama untuk preview, ESC/POS, intent Android, dan server lokal. Lebar cetak 384/576 titik untuk kertas 58/80 mm pada 203 dpi. |
| WITA                    | Zona `Asia/Makassar` (UTC+8). Semua tanggal bisnis memakai WITA.                                                                                                                                                        |

## 2. Struktur kode dan arah dependensi

```text
UI (src/routes, src/lib/components)
  -> store/state ($lib/stores/*.svelte.ts) -> service klien ($lib/services)
  -> route HTTP (src/routes/api/**/+server.ts: auth + parse + respons)
  -> use case/service server ($lib/server) -> policy/domain murni ($lib/utils, $lib/tax)
  -> adapter Cloudflare (D1, R2, Durable Object, OpenRouter)
```

- Route tipis: hanya auth, parse, dan pemetaan respons. SQL bisnis dan logika uang ada
  di `$lib/server` (allowlist import DB dari route dijaga `test:maintainability`).
- Use case kritis menerima `BranchContext` dari `requireSessionBranch`, bukan string
  cabang mentah. Setiap query tenant wajib memakai predicate `cabang_id`
  (dijaga `test:tenant-scope`).
- Kode domain tidak mengimpor route, store Svelte, atau global browser.

| Area                  | Lokasi                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout POS          | `src/lib/server/checkout/` (`checkoutUseCase.ts`, loader, statement builder)                                                                       |
| Auth, error, sesi     | `src/hooks.server.ts`, `src/lib/server/{apiAuth,domainError,sessionStore,pageAccess}.ts`                                                           |
| Resource & Katalog    | `src/lib/server/resourceRouteHelpers.ts`, `src/lib/server/services/catalogService.ts`                                                              |
| Ledger dan stok       | `src/lib/server/purchaseUseCase.ts`, `src/lib/server/stock/` (`stockReconciliation`, `stockPolicy`, `stockOfflineReview`)                          |
| Antrean & Web Orders  | `src/lib/server/orderQueue/`, `src/lib/server/orderNotifications/`, `src/lib/server/webOrders/` (`/api/antrean/web/**`, `/api/public/menu`)        |
| Kiosk multi-perangkat | `src/lib/server/kiosk/` (`cashierRealtimeHub.ts`, `coordinatedShift.ts`, `kioskD1Projection.ts`), `/api/perangkat-kasir`, `/api/pos/kiosk`, `/pos` |
| Arsip/restore         | `src/lib/server/archive/` (`archiveUseCase.ts`, `archiveSnapshot.ts`, `archiveService.ts`, `archiveChunkJob.ts`), `scripts/restore-archive.mjs`    |
| Laporan dan pajak     | `src/lib/server/reportQueries.ts`, `src/lib/tax/engine.ts`, `src/lib/services/taxService.ts`, `src/lib/services/reportPdfTables.ts`                |
| AI                    | `src/lib/server/aiGateway.ts`, `src/lib/server/ai/`                                                                                                |
| UI & State bersama    | `src/lib/stores/toastState.svelte.ts`, `src/lib/services/sessionService.ts`, `RiwayatPageView.svelte`, `BahanFormDialog.svelte`                    |
| Offline               | `src/sw.ts`, `src/lib/services/offlineSync.ts`, `src/lib/utils/offlineQueue.ts`                                                                    |
| Realtime              | `src/lib/server/realtimeWorker.js`, `realtimeDurableObject.js`, `src/lib/realtime/`                                                                |
| Skema                 | `src/lib/database/schema.ts` + `src/lib/database/schema/`, migrasi SQL di `drizzle/`                                                               |

### 2.1 Kosakata kanonik tambahan/add-on

Untuk menjaga konsistensi antara DB, API, UI, dan kode TypeScript tanpa memecah kontrak lama:

| Lapisan                    | Istilah kanonik                                           | Contoh                                                                 |
| -------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- |
| Database & migrasi SQL     | `tambahan` (tabel), `ekstra_ids` (kolom produk legacy)    | `tambahan`, `total_tambahan`, `snapshot_tambahan`, `produk.ekstra_ids` |
| Route HTTP API             | `tambahan`                                                | `/api/tambahan`                                                        |
| Kode TypeScript domain/POS | `addOn` / `AddOn`                                         | `addOnIds`, `addOnsById`, `AddOnRow`, `PosAddOn`                       |
| Label UI kasir & manajemen | `Tambahan` atau `Ekstra` (hindari `topping` di kode baru) | `EkstraTab`, `EkstraFormModal`                                         |

## 3. Alur kritis

Asisten laporan memakai kebijakan stok cabang sebagai batas analisis. Saat mode
`ignored`, konteks AI tidak memuat angka HPP/margin atau matriks profitabilitas;
pertanyaan margin dijawab deterministik dengan penjelasan data tidak tersedia.
Omzet, pengeluaran tercatat, volume, dan tren tetap dapat dianalisis. Selisih
pendapatan/pengeluaran tidak boleh disimpulkan sebagai laba aktual. Pada mode
`tracked`, margin menu hanya disertakan bila seluruh transaksi menu dalam periode
memiliki snapshot dan nominal HPP. Kegagalan membaca kebijakan menghentikan
analisis, bukan dianggap sebagai monitoring aktif.

Saat jawaban asisten laporan sedang streaming, auto-scroll mengikuti jawaban
terbaru hanya selama pengguna tetap di bagian bawah percakapan. Scroll ke atas
menghentikan auto-scroll, termasuk saat respons selesai atau gagal. Scroll kembali
ke bawah atau mengirim pertanyaan baru mengaktifkannya kembali.
Sentuhan menghentikan auto-scroll sejak gesture dimulai. Selama streaming, kartu
jawaban tidak menerima pointer agar pembaruan HTML tidak melepas target sentuhan
native; baris pesan tetap menjadi target scroll yang stabil.
Scroll pada batas atas/bawah percakapan maupun area modal tidak diteruskan ke
halaman laporan di belakangnya.

`DialogRoot` adalah fondasi dialog produksi: portal ke `document.body`, semantik
dialog, integrasi `modalFocus`, backdrop, dan pembatas scroll. `AppModal` mengatur
presentasi dialog; `ModalSheet` mengatur presentasi sheet dan gesture swipe.
Dialog fitur memakai fondasi tersebut, termasuk PIN, cropper, login, dan dropdown.
Konten panjang tetap bisa discroll tanpa meneruskan scroll ke halaman belakang.
`modalFocus` menahan posisi halaman dengan body fixed selama stack dialog belum
kosong, termasuk pada iPhone yang masih dapat menggeser viewport meski overflow
disembunyikan. Posisi halaman, nilai dan prioritas style body/root dipulihkan ketika
dialog terakhir dibuang. `DialogRoot` melepas posisi fixed sebelum router mencatat
scroll navigasi dan menguncinya kembali setelah navigasi bila dialog masih terbuka,
agar Back/Forward tidak menyimpan posisi nol dari body fixed.
Smooth scroll halaman dinonaktifkan selama lock agar router menuntaskan pemulihan
scroll sebelum posisi tujuan dikunci; nilai dan prioritas semula tetap dipulihkan.
Dialog bertumpuk tetap menjebak fokus dan Escape hanya ditangani dialog teratas.
Lapisan dialog baru ditempatkan di atas stack aktif, termasuk sheet yang token
`z-index` awalnya lebih rendah daripada induknya. Style lapisan semula dipulihkan
saat dialog dibuang.

Kedua AI memakai `AppModal`. State laporan berada di `createAiReportState`; HTTP,
validasi respons JSON/SSE, dan pelepasan reader berada di `aiReportService`.
Request aktif memiliki identitas sendiri beserta konteks cabang dan revisi sesi.
Hasil request lama tidak boleh mengubah state request penggantinya. Stop, reset,
pergantian konteks, dan penghancuran fitur membatalkan request miliknya. Menutup
dialog laporan hanya menyembunyikan percakapan; meninggalkan halaman membatalkan
stream. Auto-scroll tetap dimiliki view chat dan menghormati posisi baca pengguna.
Persetujuan transaksi tetap dimiliki `AutoApplyService`, terpisah dari fondasi UI.

Guard AST konsistensi frontend menolak dialog produksi yang membuat root sendiri.
Tes state/transport AI dapat dijalankan dengan `pnpm test:ai-report-state`; kontrak
DOM dialog dan lifecycle dibuktikan oleh `e2e/modal-focus.spec.ts` dan
`e2e/aichat-errors.spec.ts`, termasuk gesture native Chromium saat token terus
masuk serta penguncian viewport WebKit dalam konteks iPhone. Tes ini tidak
menggantikan verifikasi Safari/PWA pada iPhone fisik.

### 3.1 Checkout online

1. `GET /api/pos/catalog` mengirim katalog dengan token harga HMAC per produk/tambahan
   (berlaku 1 hari, kunci `POS_PRICE_SIGNING_KEY`).
2. `POST /api/pos/quote` menghitung ulang total di server dan mengembalikan
   `quote_token` (berlaku 5 menit).
3. `POST /api/pos/transaction` (`executeCheckout`):
   - rate limit per user, validasi payload, verifikasi `quote_token`;
   - idempotency: key yang sama dengan fingerprint sama mengembalikan hasil lama,
     fingerprint berbeda ditolak 409;
   - membaca kebijakan stok, produk, tambahan, resep; menghitung nominal dan HPP;
   - mengalokasi nomor harian tepat sebelum commit (nomor yang terbuang menjadi gap);
   - satu `db.batch` atomik: `buku_kas`, `transaksi_kasir`, pengurangan stok, ringkasan
     harian, intent audit (`audit_log_outbox`), dan event Antrean;
   - sesudah commit: publish realtime dan pengiriman push (best-effort; kegagalan tidak
     membatalkan transaksi).

### 3.2 Transaksi offline dan replay

- Cache katalog dan statistik dashboard bersifat best-effort: storage gagal
  tidak boleh membuang hasil jaringan yang valid. Snapshot lama dipakai saat
  sumber jaringan gagal atau perangkat offline. Penulisan antrean transaksi
  tetap wajib berhasil sebelum transaksi dinyatakan tersimpan lokal.
- Offline mendukung tunai dan pencatatan QRIS hanya bila katalog bertoken masih berlaku di perangkat. Pembayaran QRIS diproses di luar aplikasi; kasir wajib memastikan dana telah diterima. Transaksi tetap menunggu sinkronisasi dan bisa memerlukan peninjauan jika replay gagal.
- Transaksi disimpan di IndexedDB dengan `mode: 'offline_replay'`, `queued_at`, dan
  `idempotency_key` asli; `offlineSync.ts` memutar ulang saat online.
- Server memverifikasi token harga pada waktu `queued_at`, tetapi `queued_at` berasal
  dari perangkat sehingga dibatasi: replay lebih tua dari 3 hari ditolak 409, dan
  `queued_at` wajib berada di jendela buka–tutup sesi yang dirujuk (toleransi 15 menit).
- Replay tercatat pada jam transaksi (`queued_at`): `buku_kas.waktu`,
  `transaksi_kasir.created_at`, tanggal ringkasan harian, dan nomor harian memakai tanggal
  itu, sehingga penjualan 23.50 tetap masuk laporan hari tersebut. `created_at` buku kas,
  `updated_at`, dan mutasi stok memakai jam commit server.
- Replay yang melewati perubahan kebijakan stok dikarantina (HTTP 428) sampai pemilik
  menyetujui di `/pengaturan/pemilik/stok`.
- Hanya token epoch bertanda tangan yang dapat membuktikan revisi stok saat
  antrean dibuat. Angka revisi legacy tetap terbaca, tetapi setelah kebijakan
  pernah berubah, angka tersebut membutuhkan review pemilik. Penarikan
  persetujuan memperbarui revisi tinjauan secara atomik ke kebijakan cabang
  saat ini sebelum pemilik memberi persetujuan ulang.
- Klien mengklasifikasi kegagalan: 401/403 `auth`, 4xx konflik permanen, 429 dan 5xx
  dicoba ulang dengan backoff. Item konflik tetap di antrean dan bisa diekspor.

### 3.3 Autentikasi, peran, dan kunci halaman

- Login `POST /api/veriflogin`: rate limit per IP dan per username, bcrypt, pesan gagal
  seragam. Sesi disimpan di tabel `auth_sessions` shard cabang, cookie `zatiaras_sid`
  (`httpOnly`, `SameSite=Lax`, 24 jam). Peran dibaca ulang dari `profil` di setiap request.
- CSRF double-submit: cookie `zatiaras_csrf` harus sama dengan header `x-csrf-token`
  untuk semua mutasi `/api/*` (kecuali `csrf`, `veriflogin`, `logout`).
- Peran: `pemilik` (penuh), `kasir` (operasional), `admin` (lolos cek peran umum dan boleh
  membaca cabang lain; tulis tetap di cabang sesinya; tidak boleh mengakses endpoint
  Antrean). Peran tak dikenal ditolak.
- Kunci PIN: pemilik memilih halaman (`beranda`, `laporan`, `pengaturan`, `catat`) yang
  memerlukan PIN untuk kasir. Penegakan ada di server (`pageAccess.ts`), termasuk
  endpoint data di balik halaman itu. Kasir tetap boleh membaca laci sesi yang sedang
  aktif dan detail satu transaksi untuk cetak ulang.
- PIN benar memberi izin bersama selama 60 detik untuk seluruh halaman terkunci dan
  fitur ber-PIN, termasuk buka/tutup toko, pada sesi dan cabang yang sama. Navigasi,
  refresh, dan pembacaan status tidak memperpanjang tenggat. Setelah kedaluwarsa,
  akses terkunci berikutnya memerlukan PIN lagi. Status dibaca tanpa cache melalui
  `GET /api/pin/verify`; klien hanya menyimpan metadata izin di memori, bukan PIN.
  Logout, pergantian sesi/cabang, dan perubahan PIN membatalkan penggunaan izin lama;
  izin PIN tidak mengubah batas peran atau cabang.
- Riwayat pesanan operasional memakai `GET /api/pos/history` untuk kasir/pemilik:
  hanya penjualan POS cabang sesi, hari ini atau hari ini + enam hari sebelumnya
  dalam WITA, maksimal 200 baris per halaman. Rentang dihitung server; query tidak
  dapat mengganti sumber, tipe, atau tanggal bebas. Payload mengecualikan token
  mutasi dan metadata kebijakan stok. PIN beranda/catat tetap berlaku pada
  endpoint buku kas/laporan. PIN Pengaturan melindungi halaman konfigurasi;
  halaman menu `/pengaturan` dan kedua route riwayat operasional tetap dapat
  dibuka kasir. Pengecualian path bersifat exact agar subhalaman lain tetap terkunci.
  Riwayat pemilik tetap memakai endpoint buku kas dengan izin sebelumnya.
- Dashboard memakai alur pemuatan yang sama untuk awal halaman, refresh setelah PIN,
  dan realtime. Pemuatan sukses menghapus pesan error sebelumnya; refresh gagal
  mempertahankan data terakhir dan menampilkan error tanpa unhandled rejection.

### 3.4 Ledger manual dan kulakan

- `PATCH /api/buku-kas` untuk baris manual wajib membawa `revision`; update memakai
  compare-and-swap dan konflik 409 tanpa perubahan.
- `POST /api/bahan/purchase` menulis stok, mutasi, kas, dan HPP dalam satu batch dengan
  `operation_key` idempoten.

### 3.5 Katalog

- Produk dan resepnya disimpan dalam satu batch lewat `POST /api/produk/save-atomic`. Saldo
  stok produk tidak pernah ditulis dari payload edit; perubahan saldo lewat mutasi atau
  rekonsiliasi.
- `/api/produk`, `/api/kategori`, `/api/tambahan` memakai `makeResourceRoute`; field
  nama dan harga divalidasi di server (`assertCatalogFields`).
- Hapus produk ikut menghapus resepnya dalam satu batch; hapus kategori melepas produk
  dan menghapus kategori dalam satu batch.

### 3.6 Antrean dan notifikasi

Ringkasan di [ADR 0004](docs/adr/0004-antrean-notifications.md). Tiga tab:
Masuk (`pending` tanpa `preparation_started_at`), Diproses (`pending` +
`preparation_started_at`), dan Selesai (`done`, jendela 7 hari). Checkout POS
mengisi `preparation_started_at` saat insert sehingga order kasir langsung
Diproses; Masuk disisakan untuk sumber pesanan lain. Event pesanan ditulis di
batch checkout; perangkat membaca feed dengan cursor. Push dikirim cron tiap
menit dengan lease, backoff, dan maksimal 8 percobaan. Notifikasi bukan bukti
pembayaran.

Halaman selalu dibuka pada tab Masuk. Badge hanya tampil pada tab Masuk dan Diproses
untuk jumlah di atas nol; tab Selesai tidak menampilkan badge. Respons daftar
menyertakan `counts` per status untuk seluruh hasil pada cabang
aktif, terlepas dari pagination; `pending_count` tetap menjumlahkan Masuk dan
Diproses. Jumlah Selesai mengikuti jendela 7 hari yang sama dengan daftarnya. Saat
offline, badge menghitung pesanan yang tersimpan di perangkat dan diberi keterangan
sumber lokal.

### 3.7 Arsip dan restore

Arsip memindahkan transaksi di bawah cutoff ke R2 per chunk: klaim job, tulis snapshot dan
baca ulang, lalu hapus ID yang persis sama dalam satu batch. Ringkasan harian arsip menjaga
laporan sebelum dan sesudah arsip tetap sama. Restore memakai CLI
`scripts/restore-archive.mjs` (dry-run default, staging, satu batch final).

### 3.8 Laporan dan pajak

Laporan menggabungkan data aktif dan ringkasan arsip. PPh Final UMKM dihitung dari omzet
usaha (bukan laba) dengan ambang kumulatif Rp 500 juta per tahun; tarif lain diatur
pemilik di `/pengaturan/pemilik/pajak`.

### 3.9 AI

Semua panggilan lewat `aiGateway.ts`: timeout, deadline stream, pesan error per kelas,
dan log teredaksi. Hanya model OpenRouter `:free` yang diizinkan; model diatur env
`AI_MODEL`.

### 3.10 Pesanan web (Web Orders)

`src/lib/server/webOrders/` menghubungkan situs pemesanan pelanggan dengan tab Masuk di Antrean.
Situs mengirim `POST /api/public/web-orders/notify?outlet=<id>` tanpa body dengan Bearer
`WEB_ORDERS_TOKEN`. Backend mencocokkan outlet dengan identitas cabang dan menyiarkan
`web_orders` tanpa data pesanan. Satu langganan per sesi kasir atau pemilik memperbarui
Antrean dan banner lintas halaman. Snapshot pertama tidak berbunyi. Perangkat membunyikan
pesanan baru sekali jika suara aktif dan browser sudah mengizinkan audio. Saat halaman
terlihat, pembacaan ulang setiap 15 detik dan saat koneksi pulih menjadi cadangan.

Setelah perubahan katalog atau stok tersimpan di D1, POS mengirim
`POST /api/pos/menu?outlet=<id>` ke situs dengan Bearer yang sama. Kegagalan pengiriman
tidak membatalkan transaksi. Browser pelanggan mengambil ulang menu dari situs.

`GET /api/public/menu` melayani katalog publik; kasir melihat pesanan masuk melalui
`WebOrdersPanel.svelte` (`src/lib/services/webOrderService.ts`) dan menerima/menolak lewat
`/api/antrean/web/[id]/terima` serta `/api/antrean/web/[id]/tolak`. Saat diterima, pesanan
masuk ke alur transaksi POS kanonik dan progresnya (`processing`/`done`) disinkronkan kembali
ke situs pesanan secara best-effort.

### 3.11 Mode kios multi-perangkat (Coordinated Shift)

Ringkasan keputusan di [ADR 0005](docs/adr/0005-operasional-multi-perangkat.md). Modul di
`src/lib/server/kiosk/` (`cashierRealtimeHub.ts`, `coordinatedShift.ts`, `kioskD1Projection.ts`,
`kioskCatalog.ts`, `kioskInventory.ts`) menangani pendaftaran perangkat (`/api/perangkat-kasir`)
dan shift/penjualan cabang terkoordinasi. Kasir dan pemilik memakai `/pos` dan
`/api/pos/kiosk`; buka/tutup shift tetap di Beranda. Koordinator mencatat penjualan
lebih dulu; antrean proyeksi memperbarui D1 secara berurutan.

Untuk pembayaran baru, `kioskPosPayment.ts` memeriksa revisi keranjang di dalam Web Lock.
Retry mengirim intent lama, bukan membangun ulang dari keranjang terbaru. Aturan bentuk
pesanan bersama ada di `kioskSaleInput.ts`; harga, stok, dan izin kasir tetap keputusan server.

## 4. Konvensi kode

- **Svelte 5 runes** (`$state`, `$derived`, `$effect`, `$props`). Jangan menyalin store
  ke state lewat `$effect`; pakai `$derived`.
- **Uang**: `normalizeMoney`/`roundMoney`/`formatRupiah` dari `$lib/utils/currency`.
  `normalizeMoney` adalah kebijakan pembulatan, bukan validator input.
  Implementasi decoder dan normalisasi berada di `$lib/utils/money`; `currency.ts`
  mempertahankan API lama. Reexport memakai ekstensi `.ts` agar recovery CLI Node
  native tetap dapat memuat modul yang sama tanpa loader TSX.
- **Tanggal**: helper `$lib/utils/dateTime` (WITA). Jangan menulis ulang konversi zona.
- **Kontrak API**: resource route mengembalikan `{ ok, data }` dan melempar
  `kitError(status, pesan)`. Endpoint auth/telemetri mengembalikan
  `{ success, code, message }`; nilai `code` adalah kontrak stabil
  (`test:error-codes`).
- **Error**: pesan untuk pengguna dalam bahasa Indonesia; `catch` kosong hanya untuk
  jalur best-effort dengan alasan tertulis.
- **Input**: rapikan dengan `trimInput`. Jangan memfilter teks dengan blocklist; Svelte
  sudah meng-escape output dan server tidak memercayai klien.
- **Body request API**: baca hanya lewat `readJsonBody` (`$lib/server/requestBody`), atau
  `parseBody` untuk route CRUD resource (route tier A = resource CRUD via `makeResourceRoute`;
  route tier B = endpoint use-case langsung). JSON rusak dijawab 400 `INVALID_JSON`, body di atas
  1 MB dijawab 413 `PAYLOAD_TOO_LARGE`. Jangan memanggil `request.json()` langsung.
  Upload multipart memakai `readFormDataBody` sebelum parsing: batas request 5 MiB
  ditambah overhead multipart 256 KiB; berkas gambar tetap maksimal 5 MiB.
- **Payload tulis**: teruskan ke DB hanya kolom yang diizinkan (`pickColumns` di
  `$lib/server/payloadFields`), dan baca angka dengan `finiteNumber` agar input bukan angka
  ditolak 400, bukan menjadi `NaN`. Kolom milik server (revisi, nomor harian, biaya per
  satuan, status antrean) tidak pernah diambil dari payload.
- **Komentar**: jelaskan kenapa, bukan apa. Jangan menulis ID tiket/sprint di kode;
  riwayat ada di git.

## 5. Pengujian

| Perintah                              | Cakupan                                                      |
| ------------------------------------- | ------------------------------------------------------------ |
| `pnpm check` / `pnpm lint`            | Tipe, Prettier, ESLint                                       |
| `pnpm test:unit`                      | Seluruh `src/tests/*-tests.ts` paralel (SQLite in-memory)    |
| `pnpm test:coverage`                  | Diagnostik coverage seluruh unit dengan loader campuran      |
| `pnpm test:coverage:critical`         | Gate coverage domain kritis dengan source loader TSX tunggal |
| `pnpm exec tsx src/tests/<file> --d1` | Tes yang mendukung D1/workerd lokal                          |
| `pnpm test:operations`                | Skrip backup/restore/wipe/rilis                              |
| `pnpm test:e2e:all`                   | Playwright, server dan D1 terisolasi per run                 |
| `pnpm test:release`                   | Gate rilis penuh                                             |

`test:unit` memakai test runner bawaan Node (`node --test`, paralel 4) atas semua
`src/tests/*-tests.ts`; `pnpm test:coverage` menambah laporan coverage `src/lib`.
Benchmark manual (`*.bench.ts`) tidak ikut.

`test:coverage:critical` memakai daftar eksplisit `CRITICAL_COVERAGE_TESTS` di
`scripts/test-coverage.mjs` dan batas per modul di `scripts/coverage-policy.mjs`.
Gate mencakup uang, fingerprint, replay stok, pajak, otoritas API, validasi ledger,
sesi, snapshot dan orkestrasi arsip. Laporan JSON menyimpan runtime, scope, serta
counter asli Node di `test-results/coverage/unit-coverage.json`. Modul wajib yang
tidak terukur, counter rusak, laporan lama, atau kegagalan child tidak dapat
mengesahkan gate. CI mengunggah laporan pada artefak `domain-coverage-<SHA>`.

Node dipin melalui `.node-version`. Pengukuran domain memakai satu loader source;
coverage native CLI dan SSR tidak digabung karena transformnya berbeda. Seluruh
tes CLI/SSR tetap wajib di unit/operations dan tidak dilewati. `test:coverage`
tetap diagnostik; persentasenya tidak mewakili cakupan E2E atau seluruh produk.

Coverage menghitung juga file yang tidak pernah di-load tes (0%), selama runtime Node
mendukung `--test-coverage-include-all`. Bila tidak, skrip memberi peringatan dan angkanya
hanya mencakup file yang dimuat. Logika server diuji di sini; state klien
(`*.svelte.ts`) dan komponen dijaga oleh E2E Playwright. Logika murni klien yang perlu
dites unit dipindah ke `src/lib/utils` (contoh: `posCheckout`, `saleReceipt`).

Menambah tes: buat `src/tests/<domain>-tests.ts` (otomatis ikut `test:unit`), daftarkan
`test:<domain>` di `package.json`, dan tambahkan langkahnya di `.github/workflows/ci.yml`.
`test:docs-drift` gagal bila salah satu terlewat. Tes harus deterministik: tanpa produksi, tanpa model
berbayar, waktu dibekukan bila relevan. Reproduksi bug dengan tes yang gagal dulu.

## 6. Jebakan umum

1. Jangan memanggil `realtimeManager.unsubscribeAll()` di komponen; pakai disposer dari
   `subscribe()`.
2. Jangan menghitung pajak dari laba kotor.
3. Jangan mempercayai waktu dari perangkat untuk keputusan uang tanpa batas.
4. Jangan menulis stok langsung lewat CRUD produk/bahan; pakai save-atomic, kulakan, atau
   rekonsiliasi.
5. Rollback aplikasi tidak mengembalikan schema D1.
