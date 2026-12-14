# Panduan pengembang ZatiarasPOS

[Indeks dokumentasi](docs/README.md) · [Arsitektur](docs/ARSITEKTUR.md) · [Runbook](docs/OPERATOR-RUNBOOK.md)

Mulai dari jenis sesi dan cabang. Untuk kasir yang dikelola koordinator, telusuri
`/api/pos/kiosk`, jurnal Durable Object, lalu proyeksi D1. Untuk checkout langsung,
telusuri `catalog`, `quote`, dan `transaction`. Kedua jalur berbagi logika bisnis
di server, tetapi waktu penerimaan dan mekanisme pengulangan berbeda.

## 1. Istilah domain

| Istilah                 | Arti                                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cabang (`cabang_id`)    | `samarinda`, `balikpapan`, `berau`. Semua data diisolasi per cabang.                                                                                                                                                    |
| Shard D1                | Satu D1 per backend cabang. Lihat [pemetaan cabang dan outlet](docs/ARSITEKTUR.md).                                                                                                                                     |
| Sesi toko (`sesi_toko`) | Shift buka–tutup toko dengan modal awal. Kasir hanya boleh berjualan saat ada sesi aktif.                                                                                                                               |
| Buku kas (`buku_kas`)   | Ledger kas: satu baris per transaksi POS (`sumber = 'pos'`) atau catatan manual (`sumber = 'catat'`).                                                                                                                   |
| `transaksi_kasir`       | Baris item per transaksi POS (snapshot nama, harga, tambahan, HPP).                                                                                                                                                     |
| Bahan, resep, HPP       | Bahan baku; resep per produk per porsi (`reguler`/`jumbo`); HPP = biaya per satuan efektif (4 desimal).                                                                                                                 |
| Kebijakan stok          | `tracked` memantau stok sesuai konfigurasi produk dan resep. `ignored` melewati pengurangan stok. Kelayakan analisis margin diperiksa terpisah.                                                                         |
| Nomor harian            | Nomor `001+` per cabang dan tanggal WITA. Kios mengalokasikannya bersama jurnal, jalur langsung tepat sebelum batch D1.                                                                                                 |
| Idempotency key         | Kunci unik `(cabang_id, idempotency_key)`. Pada kios ID penjualan juga diperiksa di jurnal sebelum proyeksi.                                                                                                            |
| Snapshot struk          | Kios menyimpan struk di jurnal. D1 menyimpan `buku_kas.receipt_snapshot` untuk cetak ulang tanpa menghitung ulang dari katalog terbaru.                                                                                 |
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
- API web mengambil `BranchContext` dari `requireSessionBranch`. API kios memakai sesi
  operasional yang diverifikasi koordinator. Layanan internal memeriksa identitas
  deployment atau relay. Batasi query ke cabang terverifikasi. Lihat `test:tenant-scope`.
- Kode domain tidak mengimpor route, store Svelte, atau global browser.

| Area                  | Lokasi                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway dan backend   | `staging/branch-account-pages.mjs`, `staging/branch-account-worker.mjs`, `src/lib/server/branchIngress.ts`, `branchAccountDeployment.ts`           |
| Checkout POS          | `src/lib/server/checkout/` (`coordinatedSale.ts`, `checkoutUseCase.ts`, `statementBuilder.ts`)                                                     |
| Relay R2              | `src/lib/server/branchStorageEnvironment.ts`, `branchStorageGateway.ts`, `branchStoragePolicy.ts`                                                  |
| Auth, error, sesi     | `src/hooks.server.ts`, `src/lib/server/{apiAuth,domainError,sessionStore,pageAccess}.ts`                                                           |
| Resource & Katalog    | `src/lib/server/resourceRouteHelpers.ts`, `src/lib/server/services/catalogService.ts`                                                              |
| Ledger dan stok       | `src/lib/server/purchaseUseCase.ts`, `src/lib/server/stock/` (`stockReconciliation`, `stockPolicy`, `stockOfflineReview`)                          |
| Antrean & Web Orders  | `src/lib/server/orderQueue/`, `src/lib/server/orderNotifications/`, `src/lib/server/webOrders/` (`/api/antrean/web/**`, `/api/public/menu`)        |
| Kiosk multi-perangkat | `src/lib/server/kiosk/` (`cashierRealtimeHub.ts`, `coordinatedShift.ts`, `kioskD1Projection.ts`), `/api/perangkat-kasir`, `/api/pos/kiosk`, `/pos` |
| Arsip/restore         | `src/lib/server/archive/` (`archiveUseCase.ts`, `archiveSnapshot.ts`, `archiveService.ts`, `archiveChunkJob.ts`), `scripts/restore-archive.mjs`    |
| Laporan dan pajak     | `src/lib/server/reportQueries.ts`, `src/lib/tax/engine.ts`, `src/lib/services/taxService.ts`, `src/lib/services/reportPdfTables.ts`                |
| AI                    | `src/lib/server/aiGateway.ts`, `src/lib/server/ai/`                                                                                                |
| UI & State bersama    | `src/lib/stores/toastState.svelte.ts`, `src/lib/services/sessionService.ts`, `RiwayatPageView.svelte`, `BahanFormDialog.svelte`                    |
| Offline kios          | `src/sw.ts`, `src/lib/auth/kioskOfflineSession.ts`, `src/lib/services/{kioskOfflineReadiness,kioskPosPayment,kioskSaleOutbox,offlineSummary}.ts`   |
| Replay langsung       | `src/lib/services/offlineSync.ts`, `src/lib/utils/offlineQueue.ts`, `src/lib/stores/bayarSubmit.ts`                                                |
| Realtime dan audit    | `src/lib/realtime/`, `src/lib/server/{realtimePublisher.ts,realtimeDurableObject.js,branchMaintenanceAlarm.ts,realtimeWorker.js}`                  |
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

### 3.1 Checkout kasir

#### Cabang terkoordinasi

Ketika cabang memakai koordinator, `/pos` dan `/pos/bayar` menggunakan konteks
[kios](src/routes/pos/+layout.svelte). Pendaftaran perangkat dimulai dari login yang
berhasil. Periksa [kebijakan pemilihan](src/lib/server/kiosk/kioskLoginPolicy.ts)
serta penanda `kiosk_shift_cutover`. Izin kios yang kedaluwarsa tidak membolehkan
peralihan otomatis ke penulis D1 lama.

- `GET /api/pos/kiosk` membaca sesi, katalog dan shift. Tambahkan `?shift=1` untuk
  status shift saja. Status yang belum diketahui tidak berarti toko tutup.
- `PATCH /api/pos/kiosk` menangani buka atau tutup shift untuk sesi kasir. Pemilik
  juga memiliki jalur pengelolaan melalui `ownerKioskShift.ts`. Keduanya perlu koneksi.
- `POST /api/pos/kiosk` menerima `expectedBranch`, `expectedUserId`, dan `sale`.
  Periksa `receiptId`, `orderNumber`, dan snapshot struk pada respons. Penolakan
  definitif dari koordinator mengembalikan 409 dengan `X-Zpos-Rejected-Sale` yang
  cocok dengan ID. Kegagalan transport tidak membuktikan transaksi ditolak.

`kioskPosPayment.ts` menyimpan intent, memeriksa revisi keranjang di dalam Web Lock,
dan menggunakan ulang data yang sama saat retry. `kioskSaleInput.ts` memvalidasi
bentuk perintah. Harga, stok, izin dan shift diperiksa kembali di server.
Lihat [alur jurnal dan proyeksi](docs/ARSITEKTUR.md) untuk batas transaksi.

#### Checkout langsung dan komponen bersama

Urutan berikut berlaku pada klien tanpa koordinator. Proyeksi kios memanggil
`executeCheckout` secara internal dengan nomor dan waktu dari jurnal. Klien kios
tidak mengirim penjualan kedua ke `/api/pos/transaction`.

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
   - sesudah commit, terbitkan invalidasi realtime. Kegagalan pemberitahuan tidak
     membatalkan batch yang telah berhasil.

### 3.2 Offline dan replay

#### Kios

`src/sw.ts` menyimpan tampilan aplikasi dan memakai `NetworkOnly` untuk `/api/*`.
Kesiapan offline juga memerlukan Web Locks, IndexedDB yang dapat ditulis, identitas
yang masih cocok, shift terbuka, serta sesi dan katalog yang valid. Katalog kios
berlaku 48 jam sejak diterbitkan. Koordinator mencoba menyegarkan ketika sisa waktu
maksimal 36 jam dan membatasi percobaan saat terjadi kegagalan.

Tunai dan QRIS yang diperiksa manual disimpan di IndexedDB dengan key terpisah per
cabang dan pengguna. `startKioskContinuity` dipasang di layout utama. Saat aplikasi
aktif, perubahan koneksi, visibilitas, atau antrean dapat memicu pemeriksaan. Timer
memeriksa setiap 15 detik. Entri konflik bertanda `review` tidak dikirim lagi otomatis.
Jangan hapus antrean HP untuk mengatasi penundaan D1.

`queuedAt` lokal dipakai untuk perkiraan di HP. Waktu penjualan resmi mengikuti
penerimaan pertama oleh koordinator. Proyeksi mengisi `queued_at` dengan
`receipt.committed_at`. Periksa kedua kasus lintas tengah malam di
[arsitektur](docs/ARSITEKTUR.md).

`offlineSummary.ts` menerima salinan Beranda atau Laporan hanya dengan izin respons
server, sesuai akun, peran, cabang, dan revisi sesi. Masa simpan dibatasi sisa sesi
dan maksimal 30 menit untuk kasir atau 24 jam untuk pemilik. PIN yang dibuka sementara
tidak mengizinkan salinan halaman terkunci bagi kasir. Periode baru memerlukan server.

#### Antrean checkout langsung

- `bayarSubmit.ts` menangani antrean saat offline atau saat API mengembalikan
  kondisi kuota D1 yang didukung. Token katalog langsung berlaku satu hari. Data lokal
  harus tersimpan sebelum aplikasi menyatakan berhasil. QRIS tetap perlu konfirmasi manual.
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

- Login `POST /api/veriflogin` memeriksa batas percobaan, kredensial dan peran.
  Sesi web memakai `auth_sessions` dan cookie `zatiaras_sid` (HttpOnly, SameSite=Lax).
  [sessionStore.ts](src/lib/server/sessionStore.ts) menetapkan durasi awal enam jam,
  pembaruan paling sering sekali per jam, dan batas 16 jam sejak login.
- Sesi kios pendamping memakai `zatiaras_pos_sid`. Kredensial perangkat yang berhasil
  disiapkan berlaku hingga 48 jam. Sesi operasional dibatasi enam jam dan masa izin
  perangkat. Jika kuota D1 menghalangi login biasa, perangkat yang memenuhi syarat
  dapat memperoleh sesi operasional terbatas tanpa hak akses web umum.
  Lihat [autentikasi kasir](src/lib/server/kiosk/coordinatedCashierAuth.ts).
- CSRF double-submit: cookie `zatiaras_csrf` harus sama dengan header `x-csrf-token`
  untuk semua mutasi `/api/*` (kecuali `csrf`, `veriflogin`, `logout`).
- `pemilik` dan `kasir` memiliki izin berbeda. `admin` dapat melewati pemeriksaan
  `requireAnyRole`, tetapi tetap tunduk pada `requireExactRole`. Endpoint Antrean
  membatasi peran. Pengecualian pembacaan admin tidak menyediakan binding D1
  cabang lain pada backend satu cabang. Peran tak dikenal ditolak.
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
- `POST /api/bahan/purchase` memakai `operation_key` idempoten. Pada cabang kios
  yang memantau stok, koordinator dapat menyediakan stok lebih dahulu. Proyeksi D1
  mencatat mutasi, buku kas, dan HPP dalam satu batch. Ulangi perintah yang sama bila
  respons belum pasti.

### 3.5 Katalog

- Pada jalur CRUD yang diizinkan, produk dan resep disimpan bersama lewat
  `POST /api/produk/save-atomic`. Saldo stok produk tidak pernah ditulis dari payload edit. Gunakan
  mutasi atau rekonsiliasi.
- `/api/produk`, `/api/kategori`, `/api/tambahan` memakai `makeResourceRoute`; field
  nama dan harga divalidasi di server (`assertCatalogFields`).
- Pada cabang tanpa peralihan, hapus produk juga menghapus resepnya dalam satu batch.
  Hapus kategori melepaskan produk dari kategori sebelum menghapus kategori.

Pada cabang dengan `kiosk_shift_cutover`, [layanan katalog](src/lib/server/services/catalogService.ts)
meneruskan tambah, ubah, dan nonaktifkan produk ke [perintah katalog](src/lib/server/kiosk/kioskCatalogCommand.ts)
di `/owner/catalog`. Koordinator menolak perubahan selama rekonsiliasi stok.
Sesudah perintah masuk jurnal sebagai `catalog-updated`, respons internal
`pending_sync: true` berarti proyeksi D1 masih tertunda. Setelah proyeksi dikonfirmasi,
sistem mencoba menyegarkan katalog kios. Jika gagal, penyegaran berkala tetap berjalan.

- [0057](drizzle/0057_kiosk_catalog_projection.sql) mengatur penambahan dan perubahan
  produk dengan izin proyeksi dalam satu batch D1. Produk baru belum melacak stok
  atau bahan. Pembaruan menjaga ID, cabang, `lacak_stok`, dan `lacak_bahan`.
  Perintah hapus menonaktifkan produk dengan `is_active = 0`.
- [0058](drizzle/0058_kiosk_product_photo.sql) mempertahankan proyeksi itu dan
  mengizinkan perubahan langsung hanya pada `gambar` tanpa izin proyeksi. Nilainya
  harus `NULL`, string kosong, atau URL proxy gambar produk di cabang yang sama.
  Kolom lain termasuk `updated_at` dan `is_active` harus tetap sama.

Periksa nama lengkap 0057 di riwayat target sesuai [runbook §3](docs/OPERATOR-RUNBOOK.md).
Uji kedua jalur dengan `pnpm test:migration-matrix`, `pnpm test:sesi-toko` dan
`pnpm exec tsx src/tests/sesi-toko-tests.ts --d1`.

### 3.6 Antrean dan notifikasi

Ringkasan di [ADR 0004](docs/adr/0004-antrean-notifications.md). Tiga tab:
Masuk (`pending` tanpa `preparation_started_at`), Diproses (`pending` +
`preparation_started_at`), dan Selesai (`done`, jendela 7 hari). Checkout POS
mengisi `preparation_started_at` saat insert sehingga order kasir langsung
Diproses. Pesanan situs pelanggan ditangani terpisah di tab Masuk hingga diterima.
Event kedatangan ditulis di batch D1. Perangkat membaca feed memakai cursor.
Dalam `BRANCH_ACCOUNT_MODE=backend`, registry berada di D1 cabang dan Web Push
dinonaktifkan. Invalidasi WebSocket dan notifikasi dalam aplikasi tetap terpisah
dari bukti pembayaran.

Halaman selalu dibuka pada tab Masuk. Badge hanya tampil pada tab Masuk dan Diproses
untuk jumlah di atas nol; tab Selesai tidak menampilkan badge. Respons daftar
menyertakan `counts` per status untuk seluruh hasil pada cabang
aktif, terlepas dari pagination; `pending_count` tetap menjumlahkan Masuk dan
Diproses. Jumlah Selesai mengikuti jendela 7 hari yang sama dengan daftarnya. Saat
offline, badge menghitung pesanan yang tersimpan di perangkat dan diberi keterangan
sumber lokal.

**Kartu produksi kios.** `GET /api/antrean?production=1` menambahkan daftar pesanan
kios yang masih menunggu D1. Untuk perangkat kasir, `GET` dan `PATCH` pada
`/api/pos/kiosk?production=1&branch=…&user=…` memeriksa sesi kios, cabang dan
pengguna. Parameter `before` menelusuri peristiwa lebih lama. Setiap halaman
membaca maksimal 50 peristiwa yang belum diakui. Pesanan web dan perubahan shift
dilewati. WebSocket `kiosk_production` hanya memberi sinyal untuk memuat ulang.
Saat daftar utama siap, sesi web dapat mengambil perubahan koordinator lewat
`GET /api/antrean?production=only` tanpa mengulang kueri daftar D1. Sesi kios
menggunakan API perangkat. Di luar layar Antrean, angka navigasi yang bersumber
dari D1 dapat tertinggal selama proyeksi tertunda.

Kunci `kiosk:<id>` menyatukan kartu HP, koordinator dan D1. Transaksi yang perlu
diperiksa tidak masuk daftar lokal. Saat mengirim penjualan yang sudah diracik,
klien menyertakan `prepared` di luar `sale`. Koordinator mengambil identitas pelaku
dari sesi dan menyimpan status pada peristiwa proyeksi. Jika status tiba saat
proyeksi berjalan, pengakuan ditunda agar proyeksi idempoten menerapkan status itu
tanpa mengulangi penjualan. Revisi D1 yang lebih baru tetap berlaku. Setelah
penjualan dikonfirmasi, pengiriman ulang status juga menangani respons yang
hilang. Status tetap di HP jika pesanan belum dapat dikonfirmasi.

Pada pembacaan rutin tanpa perubahan lokal tertunda, angka Antrean di navigasi memakai
`GET /api/antrean?state=pending&limit=1&count_only=1`. Respons hanya berisi
`ok` dan `data.pending_count`. Server lama masih dapat mengembalikan satu kartu.
Peristiwa WebSocket `buku_kas` dan `transaksi_kasir` tetap memicu pembacaan ulang.
Ketika WebSocket tersambung kembali, halaman Antrean yang sedang terbuka
memuat ulang daftar dan angka bersama. Di luar halaman Antrean, koneksi ulang atau
peristiwa `kiosk_production` memicu satu pembacaan gabungan untuk akun dan cabang
aktif. Server memeriksa satu halaman jurnal koordinator yang dibatasi dan
menghapus duplikat yang sudah masuk D1. Jika hasil masih parsial, angka ditandai
belum diketahui. Ini tidak menambah polling berkala.

[0059](drizzle/0059_antrean_laporan_indexes.sql) menambah dua indeks parsial.
Hitungan Masuk dan Diproses membaca pesanan aktif, sedangkan subkueri Selesai
memakai waktu penyelesaian dalam pernyataan SQL yang sama. Untuk laporan,
pertahankan predikat transaksi manual dan ekspresi tanggal WITA di
[reportQueries.ts](src/lib/server/reportQueries.ts) sesuai indeks agar SQLite
dapat membatasi pembacaan per cabang dan rentang tanggal.

### 3.7 Arsip dan restore

Arsip per periode memerlukan shift tutup dan proyeksi kosong pada cabang terkoordinasi.
Setiap bagian mendapat reservasi dan klaim, lalu snapshot R2 dibaca ulang dan diverifikasi
sebelum penghapusan ID terpilih dalam batch. Ringkasan menjaga paritas laporan.
`scripts/restore-archive.mjs` mendukung pemeriksaan dan pemulihan lokal dengan
validasi hash. Apply remote ditolak. Pemulihan arsip berbeda dari restore backup D1.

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

`GET /api/public/menu?outlet=<id>` memerlukan Bearer `WEB_ORDERS_TOKEN` dan membaca D1
cabang yang dipetakan oleh `branchResolver.ts`. [Menu publik](src/lib/server/webOrders/publicMenu.ts)
memuat produk aktif berharga positif. Saat mode `ignored`, saldo tidak membatasi
`available`. Saat pelacakan aktif, produk dengan `lacak_stok = 1` dan saldo nol atau
negatif ditandai habis. Saldo D1 dapat tertinggal dari stok koordinator.

Polling juga memerlukan `WEB_ORDERS_URL`. [Pemetaan item](src/lib/server/webOrders/mapping.ts)
memakai `posProductId` jika dikirim. Pencocokan nama yang unik hanya berlaku
untuk item tanpa ID. Jika ID tidak dikenal, sistem tidak beralih ke pencocokan nama.
Kasir melihat pesanan masuk melalui
`WebOrdersPanel.svelte` (`src/lib/services/webOrderService.ts`) dan menerima/menolak lewat
`/api/antrean/web/[id]/terima` serta `/api/antrean/web/[id]/tolak`. Saat diterima, pesanan
masuk ke alur transaksi POS kanonik dan progresnya (`processing`/`done`) disinkronkan kembali
ke situs pesanan secara best-effort. Untuk cabang dengan penanda kios, `Terima` masuk ke
koordinator cabang (`kioskWebOrder.ts`), bukan checkout pusat. Koordinator memesan stok,
memakai nomor harian cabang dan memproyeksikan penjualan sebagai `kiosk:web:<kode>`.
Penerimaan ulang dan penolakan memakai keputusan dari jurnal yang sama, termasuk sebelum
proyeksi D1 selesai.

### 3.11 Pemeriksaan proyeksi dan pemeliharaan

`kioskProjectionQueue.ts` menjaga urutan event. Periksa status shift dan jumlah
tertunda melalui `GET /api/perangkat-kasir` dengan sesi pemilik. Jika jumlah tidak
turun, periksa log `kiosk_projection_deferred` dan bedakan `d1_daily_limit` dari
`projection_failed`. Pengakuan event dilakukan setelah konfirmasi D1.
`branchMaintenanceAlarm.ts` menjalankan audit dan retensi secara terpisah.

Untuk menelusuri selisih penjualan kios, periksa dua tahap berikut.

- **Sebelum penulisan.** [Proyektor](src/lib/server/kiosk/kioskD1Projection.ts)
  meneruskan nominal dan jumlah item struk jurnal sebagai data internal ke
  [checkout](src/lib/server/checkout/checkoutUseCase.ts). Keduanya harus cocok
  dengan perhitungan dari item dan token harga. `pnpm test:sesi-toko` dan
  `pnpm exec tsx src/tests/sesi-toko-tests.ts --d1` memeriksa penolakan tanpa
  penjualan atau perubahan stok, pengulangan setelah perubahan harga, dan
  penolakan saat nominal tunai berubah pada ID yang sama.
- **Sesudah penulisan.** `pnpm test:shift-workerd` menyimulasikan D1 yang sudah
  menyimpan transaksi tetapi koordinator belum mengonfirmasi entri jurnal. Tes
  memeriksa ID, nomor antrean, struk, detail, mutasi, saldo stok dan ringkasan
  penjualan pada tiga cabang lokal. Saat menyelidiki kasus serupa, cocokkan
  `kiosk:<id>` di `buku_kas.idempotency_key` sebelum mengambil tindakan.

### 3.12 Antarmuka dan asisten laporan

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
| `pnpm test:release`                   | Rangkaian pengujian rilis lokal sesuai `package.json`        |

**Windows.** Sebagian tes di `scripts/staging.test.mjs` menjalankan Bash. Jika
tes validasi rilis gagal, periksa `where.exe bash` dan `bash --version`. Bila
Windows memilih Bash dari WSL yang belum aktif, buka Git Bash atau dahulukan
folder `bin` Git for Windows di PATH sesi terminal. Periksa kembali versi Bash.
Untuk menguji validasi cabang dan urutan migrasi secara terpisah, jalankan
perintah berikut dari direktori proyek.

```sh
node --test --test-name-pattern="^development |^single-branch production release|^production refresh requires the complete ordered migration ledger" scripts/staging.test.mjs
```

Untuk alur lintas akun, jalankan `pnpm test:branch-ingress` dan `pnpm test:web-orders`.
Setelah `pnpm build`, gunakan `pnpm test:branch-account-compiled` untuk gateway dan
tiga backend terisolasi. Gunakan `pnpm test:shift-workerd` dan `pnpm test:kiosk-browser`
untuk skenario beberapa perangkat. `pnpm test:offline` menguji kontrak lokal.
Skenario peluncuran PWA hasil build ada di
[compiled-offline-launch.spec.ts](e2e/compiled-offline-launch.spec.ts).
Tes lokal tidak memastikan versi, kuota, atau keadaan transaksi produksi.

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
hanya mencakup file yang dimuat. State klien juga memiliki tes unit seperti
`store-state-tests.ts`. Playwright memeriksa interaksi komponen dan browser.
Logika murni klien dapat diuji terpisah di `src/lib/utils`.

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
