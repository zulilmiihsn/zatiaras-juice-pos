# Arsitektur ZatiarasPOS

[Indeks](README.md) · [Panduan pengembang](../DEVELOPER-GUIDE.md) · [Runbook](OPERATOR-RUNBOOK.md)

ZatiarasPOS memakai satu basis kode SvelteKit yang dibagi menjadi modul bisnis.
Deployment lintas akun menjalankan backend yang sama dengan identitas, D1, dan
koordinator masing-masing cabang. Dokumen ini menjelaskan isi repo. Untuk memastikan
versi yang melayani suatu cabang, cocokkan artefak, konfigurasi, status koordinator,
dan ledger migrasi target sesuai runbook.

## Satu alamat untuk tiga cabang

```mermaid
flowchart TD
    P["PWA kasir atau pemilik"] --> G["Pages dan gateway"]
    P <--> L["Penyimpanan HP"]
    G --> S["Worker Samarinda"]
    G --> B["Worker Balikpapan"]
    G --> R["Worker Berau"]
    S --> DS[("D1 Samarinda")]
    B --> DB[("D1 Balikpapan")]
    R --> DR[("D1 Berau")]
    S --> T["Relay penyimpanan"]
    B --> T
    R --> T
    T --> O[("R2 bersama")]
```

Diagram ini memperlihatkan kepemilikan data. Diagram penjualan di bawah memperlihatkan
kapan koordinator menulis ke D1.

- **Produksi.** [Wrapper Pages](../staging/branch-account-pages.mjs) menjalankan gateway.
  [Generator konfigurasi](../scripts/branch-production-candidate-config.mjs) membentuk
  konfigurasi per target. Nama direktori `staging/` juga dipakai oleh komponen produksi.
- **Staging.** Pages meneruskan permintaan ke Worker gateway staging. Backend dan data
  uji terpisah, tetapi penggunaan kuota akun dapat memengaruhi cabang produksi yang sama.
- **Lokal.** Setup UAT standar menyiapkan Samarinda. Pengujian
  [tiga backend](../scripts/branch-account-compiled.test.mjs) memakai Workerd terisolasi.
  Keduanya tidak membuktikan kondisi jaringan atau kuota Cloudflare yang sebenarnya.

| Cabang sesi  | Outlet situs pesan | Binding D1            |
| ------------ | ------------------ | --------------------- |
| `samarinda`  | `juanda`           | `DB_SAMARINDA_GROUP`  |
| `balikpapan` | `kutilang`         | `DB_BALIKPAPAN_GROUP` |
| `berau`      | `merah-delima`     | `DB_BERAU_GROUP`      |

Pemetaan ada di [branchResolver.ts](../src/lib/server/branchResolver.ts). Gateway
memilih cabang dari formulir login. Sesudah login, petunjuk rute bertanda tangan terikat
pada sesi. Backend memeriksa relay, sesi, peran, izin halaman, dan cabang sesuai jenis
permintaan. Lihat [branchIngress.ts](../src/lib/server/branchIngress.ts) dan
[hooks.server.ts](../src/hooks.server.ts). Jika tujuan gagal, permintaan tidak dialihkan
ke database lain. Gateway dan layanan penyimpanan bersama tetap dapat memengaruhi
beberapa cabang sekaligus.

Menu publik dipetakan dari outlet dan memerlukan token antarlayanan. Gambar publik
dipetakan dari key produk yang valid. [Relay R2](../src/lib/server/branchStorageGateway.ts)
memeriksa otoritas cabang dan key objek. Arsip mempunyai aturan akses tersendiri.

## Siapa yang memutuskan penjualan?

Pada cabang terkoordinasi, HP mengirim perintah penjualan ke `POST /api/pos/kiosk`.
Durable Object `cashier:<cabang>` menerima perintah semua perangkat cabang tersebut.
Body `lookup` pada rute yang sama hanya membaca jurnal: aplikasi Android memakainya untuk
mencocokkan penjualan atau Catat berstatus REVIEW tanpa mencatat ulang.
Untuk Catat, balasan `recorded` menyertakan `entryId` yang cocok dan `pendingSync` bertipe boolean.
Jika salah satunya tidak valid, kasus tetap terbuka di HP.
Satu HP dapat keluar tanpa menutup shift perangkat lain. Data dashboard dapat
tertinggal dari jurnal kasir.

```mermaid
flowchart TD
    A["Kasir mengonfirmasi pembayaran"] --> B{"HP online?"}
    B -->|Tidak dan sudah siap| C["IndexedDB di HP"]
    C -->|Kembali online| D["API kios"]
    B -->|Ya| D
    D --> E{"Koordinator menerima?"}
    E -->|Ditolak| F["Periksa konflik"]
    E -->|Ya| G["Jurnal cabang dan nomor harian"]
    G --> H["Struk resmi"]
    G --> I["Antrean proyeksi"]
    I --> J{"Batch D1 terkonfirmasi?"}
    J -->|Belum| I
    J -->|Ya| K["Riwayat dan laporan"]
```

Diagram menunjukkan hasil yang diketahui. Jika respons hilang, perangkat belum tahu
apakah penjualan sudah diterima. Gunakan **Periksa pembayaran** dengan ID dan isi
semula. Jangan membuat ID baru untuk pembayaran yang sama.

1. [Klien pembayaran](../src/lib/services/kioskPosPayment.ts) memakai Web Locks,
   revisi keranjang, dan ID per pembayaran. Permintaan yang belum jelas hasilnya
   dipertahankan agar dapat diperiksa kembali.
2. [API kios](../src/routes/api/pos/kiosk/+server.ts) memeriksa konteks sesi dan
   meneruskan penjualan ke [koordinator](../src/lib/server/kiosk/cashierRealtimeHub.ts).
   Permintaan ulang yang cocok mengembalikan hasil semula. Isi berbeda untuk ID yang
   sudah dipakai ditolak.
3. [Pencatatan penjualan](../src/lib/server/checkout/coordinatedSale.ts) memvalidasi
   harga dan pembayaran. Dalam satu transaksi penyimpanan koordinator, sistem memeriksa
   shift, memperbarui total, mencadangkan stok sesuai kebijakan, mengalokasikan nomor
   harian WITA, serta menyimpan struk dan entri proyeksi.
4. [Proyeksi D1](../src/lib/server/kiosk/kioskD1Projection.ts) menyalin peristiwa sesuai
   urutan jurnal. Buka dan tutup shift, penjualan, kulakan, perubahan katalog,
   kebijakan stok, serta rekonsiliasi mempunyai penanganan sesuai jenisnya.
   Setiap putaran memproses paling banyak tiga peristiwa. Entri terdepan yang
   belum terkonfirmasi menahan entri berikutnya.
5. Untuk penjualan, [checkout](../src/lib/server/checkout/checkoutUseCase.ts) memakai
   kunci `kiosk:<id>` dan nomor dari jurnal. Sebelum menulis penjualan, sistem
   menghitung ulang nominal dan jumlah item dari pesanan dengan token harga yang
   ditandatangani. Jika salah satunya berbeda dari struk jurnal, proyeksi berhenti.
   Satu batch D1 mencakup `buku_kas`, `transaksi_kasir`, mutasi yang berlaku,
   ringkasan harian, intent audit, dan event Antrean.
6. Proyektor mencocokkan nominal, jumlah item, dan nomor antrean sebelum mengonfirmasi
   entri jurnal. Jika D1 berhasil menyimpan penjualan tetapi konfirmasi terputus,
   pengulangan dengan kunci dan isi yang sama memakai hasil tersimpan. Omzet dan
   pengurangan stok tetap dihitung satu kali.

Alarm kasir dijadwalkan saat ada pekerjaan. Pada backend cabang, kode meminta alarm
sekitar lima detik setelah pencatatan dan menyiapkan percobaan ulang sebelum mengakses
D1. Waktu tersebut adalah jadwal internal. Lamanya sinkronisasi tetap bergantung pada
antrean, ketersediaan D1, dan hasil validasi.

## Perubahan katalog kios

Pada cabang terkoordinasi, [perintah produk](../src/lib/server/kiosk/kioskCatalogCommand.ts)
masuk jurnal sebagai `catalog-updated`. Proyektor menulis perubahan dan mengelola
izin proyeksi dalam satu batch D1. Setelah konfirmasi, koordinator mencoba
memperbarui katalog kios. Selama sinkronisasi tertunda, tampilan menu yang membaca
D1 dapat berbeda dari keadaan di koordinator.

[0057](../drizzle/0057_kiosk_catalog_projection.sql) mengizinkan proyeksi menambah,
mengubah, dan menonaktifkan produk. Hapus fisik tetap diblokir. [0058](../drizzle/0058_kiosk_product_photo.sql)
mempertahankan aturan ini dan mengizinkan pembaruan langsung khusus kolom gambar
dengan foto dari cabang yang sama atau nilai kosong. Lihat [runbook §3](OPERATOR-RUNBOOK.md)
untuk memeriksa riwayat tiap cabang.

## Dua jalur checkout

**Kios terkoordinasi.** Konfigurasi cabang dan penanda `kiosk_shift_cutover` menentukan
penggunaan koordinator. Kode juga menangani kegagalan pemeriksaan akibat kuota D1.
[Aturan pemilihan](../src/lib/server/kiosk/kioskLoginPolicy.ts) dan trigger migrasi
melindungi cabang dari penulis shift dan stok lama.

**Checkout langsung.** Cabang tanpa peralihan masih memiliki `catalog`, `quote`, dan
`transaction` di bawah `/api/pos`. Jalur ini menulis ke D1 melalui `executeCheckout`.
Antrean lamanya memakai [offlineSync.ts](../src/lib/services/offlineSync.ts).
Proyeksi kios menggunakan kembali logika checkout di server. Jangan mengarahkan antrean
kios ke endpoint transaksi langsung saat terjadi gangguan.

### Jam transaksi dan pergantian hari

- Pada kios, HP menyimpan `queuedAt` untuk ringkasan dan antrean lokal. Saat sinkron,
  [pengirim](../src/lib/services/kioskSaleOutbox.ts) mengirim objek `sale` tanpa waktu
  antrean HP. Koordinator menentukan `receipt.committed_at` saat menerima penjualan
  pertama. Tanggal dan nomor harian mengikuti waktu itu di zona `Asia/Makassar`.
- Jika pembayaran dicatat di HP pukul 23.50 WITA lalu baru diterima koordinator pukul
  00.05, penjualan masuk tanggal berikutnya bila shift masih sah. Jika koordinator sudah
  menerima pukul 23.50 dan hanya D1 yang menyusul pukul 00.05, tanggal tetap hari pertama.
- Pada replay langsung, server memeriksa `queued_at` perangkat, usia maksimal tiga hari,
  toleransi jendela shift 15 menit, dan token harga. Batas usia replay perangkat ini
  tidak berlaku pada jurnal kios tepercaya yang sudah diterima koordinator.

## Batas kemampuan offline

[Service worker](../src/sw.ts) menyimpan tampilan dan aset build. Rute `/api/*` memakai
`NetworkOnly`. Aplikasi sendiri memilih data privat yang boleh disimpan secara lokal.

| Penyimpanan          | Isi dan batas                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Cache Storage        | Tampilan kasir, pembayaran, dan aset yang sudah terpasang.                                        |
| localStorage         | Konteks sesi, snapshot katalog, keranjang, intent yang belum pasti, dan ringkasan yang diizinkan. |
| IndexedDB            | Penjualan lokal per cabang dan pengguna, termasuk catatan yang perlu ditinjau.                    |
| Durable Object kasir | Shift bersama, stok operasional, jurnal dan urutan sinkronisasi cabang.                           |
| D1                   | Sesi web, katalog, buku kas, detail, ringkasan, data antrean, dan audit per cabang.               |
| R2                   | Gambar produk dan snapshot arsip terverifikasi.                                                   |

[Kesiapan kios](../src/lib/services/kioskOfflineReadiness.ts) memeriksa dukungan
Web Locks, cache kasir, dan kemampuan tulis IndexedDB. Snapshot harus cocok dengan
identitas, shift terbuka, dan katalog yang masih berlaku. Antrean kios menampung
maksimal 1.000 catatan per pasangan cabang dan pengguna. Penyimpanan penuh dapat
menggagalkan pencatatan lebih awal.

Aplikasi memeriksa sinkronisasi ketika aktif, termasuk saat koneksi kembali, halaman
terlihat lagi, atau antrean berubah. Browser yang ditutup atau ditangguhkan dapat
menghentikannya. Konflik perlu ditinjau. Antrean koordinator kosong tidak membuktikan
semua HP sudah mengirim. Lihat [langkah kasir](PANDUAN-KASIR.md).

## Pesanan yang sedang diracik

**Kasir → Antrean** membuka tab **Diproses**. Antrean menggabungkan pesanan lokal
dengan jurnal koordinator untuk akun dan cabang aktif. Sesi web menambahkan data D1
dengan kunci yang sama, `kiosk:<id>`, agar pesanan tampil sekali. Penyelesaian di HP disimpan
di IndexedDB. Saat pertama menerima penjualan yang sudah selesai, koordinator menandai
peristiwa proyeksi dalam transaksi penyimpanan yang sama. Pengiriman ulang status
menangani balasan terputus dan perubahan selama sinkronisasi. Struk dan nilai transaksi
tetap sama. Pesanan situs mengikuti alur penerimaan tersendiri.

## Layanan pendukung

- **Laporan.** [Agregasi D1](../src/lib/server/reportQueries.ts) membaca ringkasan
  penjualan harian, ringkasan produk, buku kas manual, dan ringkasan kas arsip.
  [Arsip](../src/lib/server/archive/archiveChunkJob.ts) memverifikasi isi objek R2
  sebelum menghapus baris terpilih. Backup D1 tidak mencakup R2, jurnal, atau antrean HP.
- **Pesanan web.** [Integrasi](../src/lib/server/webOrders/useCase.ts) mengambil pesanan
  outlet dan menunggu keputusan kasir. Identitas produk mengikuti `posProductId`.
  Item lama tanpa ID memerlukan nama yang cocok dengan tepat satu produk aktif.
  Penerimaan pada cabang kios memakai jurnal
  yang sama dan kunci proyeksi `kiosk:web:<kode>`. Pengiriman balik status dapat tertunda.
- **Masukan pelanggan.** [Modul masukan](../src/lib/server/webOrders/feedback.ts) membaca
  masukan outlet dari database website melalui sambungan pesanan web, khusus pemilik.
  POS tidak menyimpan salinannya. Masukan baru memakai sinyal `web_orders` yang sama.
- **Realtime.** WebSocket melalui `/api/realtime` memberi tahu klien untuk membaca
  ulang data setelah commit D1. Peristiwa `kiosk_production` memberi tahu sesi web
  saat koordinator menerima pesanan kios atau status selesai. Kegagalan siaran
  tidak membatalkan transaksi. Pembacaan rutin angka Antrean memakai
  `/api/antrean?count_only=1`. Di luar halaman Antrean, koneksi ulang WebSocket atau
  `kiosk_production` memicu satu pembacaan gabungan D1 dan satu halaman jurnal
  koordinator untuk akun dan cabang aktif, tanpa polling tambahan. Jurnal yang
  parsial menghasilkan status belum diketahui. Layar Antrean tetap memuat kartu
  pesanan. Saat offline, angka bersumber dari data perangkat jika tersedia.
  Registry perangkat berada di D1 cabang. Web Push dan pengiriman alert pemilik melalui
  push dinonaktifkan dalam mode backend lintas akun.
- **Pemeliharaan.** [Alarm terpisah](../src/lib/server/branchMaintenanceAlarm.ts)
  menjadwalkan pemrosesan audit per jam dan retensi harian dengan pergantian hari
  pukul 03.00 UTC. Alarm ini terpisah dari proyeksi kasir.
- **AI.** [Gateway AI](../src/lib/server/aiGateway.ts) menangani permintaan OpenRouter,
  batas waktu, dan kegagalan model. Logika transaksi tetap mengikuti validasi server.

Untuk prosedur pemulihan dan batas verifikasi produksi, gunakan
[runbook operator](OPERATOR-RUNBOOK.md).
