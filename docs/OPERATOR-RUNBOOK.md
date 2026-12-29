# Runbook Operator — ZatiarasPOS

[Indeks](README.md) · [Panduan kasir](PANDUAN-KASIR.md) · [Arsitektur](ARSITEKTUR.md)

Gunakan prosedur lintas akun untuk operasi rutin. Pastikan identitas akun, cabang,
versi aktif, dan lingkungan sebelum bertindak. Jalankan operasi rilis dari revisi
bersih yang sesuai dengan artefak CI. Simpan kredensial dan inventaris di luar repo.

- **Transaksi tidak muncul** — periksa HP, jurnal koordinator, lalu D1 di [§0](#0-aturan-dasar). Untuk
  mencocokkan transaksi yang benar-benar terjadi, gunakan [§5](#5-smoke-per-cabang).
- **Backup dan pemulihan** — gunakan [§1](#1-backup-tiga-d1-aktif) untuk D1 aktif serta [§2.5](OPERATOR-RUNBOOK-D1.md#25-restore-sungguhan) untuk batas restore.
  [§2.1–2.3](OPERATOR-RUNBOOK-D1.md#21-baseline-sumber-lama-untuk-latihan) mencatat latihan dengan perkakas lama. [§2.4](OPERATOR-RUNBOOK-D1.md#24-peralihan-awal-tiga-cabang-dalam-satu-jendela) khusus peralihan awal.
- **Perubahan skema dan aplikasi** — gunakan [§3](#3-migrasi-skema) dan [§4](#4-deploy-aplikasi). Pilih jalur rilis sesuai
  status shift. Jika pemeriksaan gagal, lihat [§6](#6-pemicu-stoprollback).
- **Stok dan notifikasi** — lihat [§7–8](#7-monitoring-stok-per-cabang). Untuk pesanan web dan foto, gunakan [§11](#11-pesanan-web-zatiarasjuice-di-tab-masuk).

Instruksi berikut menjelaskan prosedur. Status aktif harus dibuktikan dari target
yang sedang diperiksa. Jangan menganggap deploy, migrasi, atau pemeriksaan sudah
berhasil hanya karena langkahnya ada di sini.

## 0. Aturan dasar

- Backup dan verifikasi **sebelum** migrasi, deploy yang mengubah perilaku data, wipe,
  atau restore.
- Satu shard sekali jalan. Berhenti pada kegagalan pertama; jangan mengulang perintah
  secara buta.
- Deploy hanya lewat workflow GitHub **Deploy** dari artifact CI. Jangan deploy output
  build dari laptop.
- Rollback aplikasi tidak mengembalikan schema D1.
- Simpan backup di luar repository, di media berbeda dari sumber.

### Memilih mode Deploy

[Workflow](../.github/workflows/deploy.yml) masih menampilkan opsi lama di formulir.
Pilih `target=branch-account-staging` secara eksplisit. Periksa juga semua input
`branch_production_*` dan pilihan operasi lain. Nama target saja tidak menjamin
pekerjaan hanya menyentuh staging. Pilih satu mode per run. Gunakan `dry_run=true`
untuk validasi awal. Verifikasi artefak tidak menggantikan hasil pemeriksaan target.

### Jalur aktif setelah pemisahan akun

Gunakan workflow **Deploy** dengan `target=branch-account-staging` dan artefak CI yang
lulus. Deploy staging tiga akun tidak memakai opsi produksi. Untuk memperbarui Worker
kasir produksi yang sudah aktif, gunakan `branch_production_candidate=refresh` setelah
preflight; mode itu tidak mengganti Pages atau melakukan cutover ulang. Versi rollback
Worker dicatat di summary. Jangan rollback ke penulis lama atau mengganti D1 aktif.
Setelah Worker terverifikasi, gunakan `branch_production_pages_paused=refresh` dengan
artefak yang sama. ID deployment saja belum membuktikan propagasi. Workflow menunggu
secara terbatas sampai login publik merujuk aset rilis dan hash semua aset entry cocok;
jika tidak, Pages kembali ke deployment sebelumnya.

Mode aplikasi saat shift aktif adalah
`branch_production_candidate=rolling:<ID CI baseline>:<ID run Deploy rolling staging>`
untuk target yang sama. Jalankan `dry_run=true` lebih dulu. Kandidat harus lulus CI,
latihan staging untuk pasangan versi yang sama, dan verifikasi operator; pastikan
backup aktif yang sudah diverifikasi tersedia dan minta persetujuan rilis produksi.
Mode ini tidak menjalankan migrasi, cutover, atau restore. Baseline tanpa tag SHA
Worker dan probe readiness tetap harus diperbarui sekali melalui jalur shift tertutup.
Perhatikan batas retensi aset dan rollback di [ADR 0008](adr/0008-rilis-saat-shift-aktif.md).

### Latihan satu backend staging

Untuk latihan dari SHA `main` dengan CI hijau, gunakan `target=branch-account-staging`
dan `branch_route_drill=single:samarinda` atau `single:berau`. Verifikasi lebih dulu
`dry_run=true`; eksekusi latihan memakai `dry_run=false`. Mode ini tidak menerapkan
migrasi, mengganti Pages/gateway, atau merilis ke produksi. Seluruh aset immutable
kandidat harus sudah tersedia dengan hash yang sama di Pages staging. Bila berbeda,
latihan berhenti sebelum upload; jangan melewati pemeriksaan aset. Langkah promosi
hanya mendapat token cabang tujuan. Bandingkan hasil pemeriksaan versi/deployment
kedua backend staging lainnya sebelum dan sesudah latihan, termasuk saat gagal.

### Sumber artefak development untuk staging

CI pada push `development` menerbitkan artefak staging berdasarkan SHA. Untuk verifikasi
baca-saja, dispatch **Deploy** dengan `--ref development`, `target=branch-account-staging`,
`staging_ref=development`, `dry_run=true`, serta SHA dan ID CI dari **branch development**.
Job deploy harus tetap dilewati. Jangan masukkan mode produksi, backup, restore, atau
latihan rolling dengan sumber ini.

Artefak `development` hanya untuk dry-run selama environment rilis masih memiliki hak
tulis produksi. Dispatch dari branch resmi pun tidak boleh mengeksekusi kode development
dengan token tersebut. Deploy sebenarnya tetap memakai CI push dan workflow dari
`main`, baik untuk staging maupun operasi produksi.
CI harus berasal dari repo, branch, dan SHA yang sama; build ulang lokal tidak diterima.

Sebelum mengizinkan deploy langsung dari development, sediakan environment yang hanya
mewarisi kredensial staging. Periksa scope efektif Cloudflare (termasuk Workers dan Pages):
bila token masih dapat menulis ke seluruh akun yang juga berisi produksi, nama secret
yang berbeda bukan isolasi. Jangan memperluas izin environment lama. Uji promosi artefak
yang sama dan rollback sebelum memensiunkan branch pengirim lama.

Pilihan workflow satu akun `production` dan `staging`, package command deploy/setup
legacy, serta restore/migrasi/rollback/wipe remote berbasis binding legacy ditolak pada
branch rilis ini. Jangan memanggil Wrangler secara langsung untuk melewati pengaman.
Backup manual tetap boleh; uji pemulihan penuh tersedia di Workerd lokal. Pemulihan
backup D1 penuh di Cloudflare dan pemulihan koordinator produksi belum tersertifikasi.

### Arsip dan shift terkoordinasi

Tutup shift dan tunggu proyeksi cabang selesai sebelum mengarsipkan. Setiap bagian arsip
memegang reservasi pada koordinator yang juga memproses buka shift. Jika buka shift menang,
arsip tidak boleh lanjut; jika arsip menang, tunggu bagian itu selesai. Bila Worker terputus,
koordinator baru melepas reservasi setelah klaim D1 sudah terminal atau berhasil dibatalkan
setelah lease habis. Jangan menghapus job atau membuka shift langsung di D1. Status Antrean
yang tidak dapat dibaca bukan berarti nol. Saat mempromosikan atau rollback perubahan ini,
pastikan tidak ada job arsip aktif dan tidak ada operator yang memulai arsip selama pergantian versi.

### Uji penerimaan kasir sebelum promosi

Di APK Kotlin, buka Kasir saat online setelah shift aktif agar perangkat menerima izin
tunai offline. Izin berlaku hingga 24 jam sejak diterbitkan, dibatasi masa berlaku katalog,
dan terikat ke akun, shift, serta cabang. Uji pembayaran tunai setelah lebih dari 30 menit
offline. Periksa struk dan sinkronisasi setelah sambungan pulih.

Gunakan **staging**, akun uji, dan catat SHA/ID artefak, cabang, perangkat, browser, serta
saldo awal. Jangan membuat transaksi uji di produksi. Untuk perubahan kasir, cocokkan:

1. Di HP A yang sudah siap, putus jaringan dan simpan pembayaran tunai atau QRIS. Tutup browser,
   buka kembali; keranjang baru tidak boleh berisi penjualan lama.
2. Jual produk yang sama di perangkat B saat online. Sambungkan A dan tetap di Beranda.
   Periksa satu struk resmi per pembayaran yang diterima, total kas, stok, dan laporan.
   Jika stok tidak cukup, A harus menampilkan **Perlu diperiksa**, bukan struk resmi.
3. Dengan dua tab pada perangkat yang sama, biarkan kedua tab melihat keranjang yang sama.
   Setelah pembayaran pertama, konfirmasi tab lama tidak boleh membuat penjualan kedua.
   Pesanan baru dengan isi identik tetap sah. Catat nomor struk dan selisih sebelum/sesudah.
4. Ulangi logout, ganti akun/cabang, dan buka halaman laporan yang dikunci PIN saat
   offline. Data lama tidak boleh muncul atau tersinkron sebagai akun baru. Periksa antrean
   tiap HP; status kosong di server tidak membuktikan semua HP sudah mengirim.
5. Pada HP toko dengan katalog representatif, ukur waktu buka Kasir, cari produk, dan
   konfirmasi tunai; catat ukuran katalog, jumlah antrean serta waktu, bukan sekadar “cepat”.
   Coba ukuran layar kecil, pembesaran teks, navigasi fokus dan ruang simpan terbatas.
   Kasir harus bisa membedakan status dari teks dan tahu tindakan berikutnya tanpa melihat warna.

### Ketika transaksi belum terlihat

1. **HP asal.** Periksa status lokal, akun, cabang, dan shift. Jika respons terputus,
   gunakan **Periksa pembayaran** dengan ID semula. Jangan mengirim transaksi baru.
   Status **Perlu diperiksa** memerlukan pencocokan dengan pemilik.
2. **Koordinator.** Jika struk resmi sudah ada, periksa **Pengaturan → Kelola usaha →
   Status dan sinkron kasir → Periksa status**. Bila pembacaan gagal, status belum
   diketahui. Hitung antrean pada setiap HP secara terpisah.
3. **D1.** Cocokkan tanggal WITA, nomor, shift, total, dan detail setelah sinkronisasi.
   Bila antrean tidak bergerak, periksa log `kiosk_projection_deferred` per cabang.
   `d1_daily_limit` menandai kendala kuota. Untuk `projection_failed`, periksa
   urutan peristiwa, ledger migrasi, dan kesesuaian konfigurasi cabang.
4. **Jika masalah berlanjut**, simpan waktu, cabang, ID operasi yang relevan, serta
   status terakhir tanpa data pelanggan. Proyeksi memproses maksimal tiga peristiwa
   per putaran dan berhenti pada peristiwa pertama yang belum dikonfirmasi. Jangan
   melewati entri, memajukan penanda konfirmasi, atau menghapus jurnal secara manual.

### Kasir di `/pos`

Akun kasir masuk ke `/pos`; pemilik tetap masuk ke Beranda dan membuka `/pos` melalui menu
**Kasir**. Keduanya memakai koordinator cabang untuk shift dan penjualan. Gunakan dialog
**Buka/Tutup Toko** di Beranda saat layanan tersedia. Layar Kasir tetap untuk penjualan;
**Periksa pembayaran** muncul hanya jika masih ada pembayaran yang belum terkonfirmasi.
PIN tetap mengikuti kebijakan cabang. Kasir, shift dan penjualan mengikuti sesi web
yang sama pada perangkat terdaftar. Perpanjangan sesi web memperbarui akses koordinator.
Saat kuota D1 habis, akses yang sudah terverifikasi tetap dibatasi masa berlaku terakhir.
Login perangkat melalui jalur cadangan tidak memberikan akses web.
Pada cabang terkoordinasi, gunakan `/pos`. Rute prototipe `/operasional` sudah
dihapus. Jika masih ada tab lama, pastikan pembayaran dan antreannya sudah diperiksa
sebelum menutup tab. Jangan mengalihkan penjualan ke penulis D1 lama.

Perubahan kebijakan stok cabang terkoordinasi harus diterima koordinator dahulu dan
masuk D1 lewat antrean yang sama dengan penjualan. Jangan mengubah `stock_policy` langsung
atau membuat permit manual. Perubahan yang dikonfirmasi koordinator dapat belum terlihat
di laporan ketika sinkronisasi D1 tertunda. Untuk menyalakan kembali, tutup shift, hitung
stok fisik, dan tunggu antrean sinkronisasi kosong sebelum finalisasi. Saat hasil belum
terkonfirmasi, jangan buka shift baru atau mencoba mengganti saldo di D1. Periksa kembali
job yang sama; pengulangan finalisasi tidak menggandakan mutasi stok.

Kulakan bahan yang sudah ada memakai menu stok biasa saat monitoring aktif. Kasir bisa
memakai stok begitu koordinator mengonfirmasi kulakan. Riwayat, kas, dan HPP baru berubah
bersama dalam satu batch D1. Jika tombol mengabarkan sinkronisasi tertunda, jangan buat
kulakan kedua untuk bahan dan pengeluaran yang sama. Jika hasil belum terkonfirmasi,
ulangi dari dialog yang sama agar kunci operasi tetap sama.

Rilis dukungan stok terkoordinasi hanya setelah matikan, nyalakan, dan kulakan lulus di
staging. Migrasi permit `0054`–`0055` perlu backup dan preflight skema sebelum deploy
aplikasi; rollback aplikasi hanya saat shift tertutup dan antrean kosong agar versi lama
tidak membaca event baru.

### Checkout tunai dan QRIS saat HP offline atau server terganggu

Masuk saat online dan pastikan shift terbuka telah dikonfirmasi pada setiap HP.
Aplikasi menyiapkan sesi, katalog, dan tampilan kasir. Penyimpanan harus dapat
ditulis, Web Locks harus tersedia, dan sesi serta katalog harus masih berlaku.
Jika belum siap, sambungkan kembali HP terlebih dahulu.

Mode lokal juga bisa digunakan saat HP masih tersambung tetapi server sementara
gagal memeriksa sesi (misalnya karena limit, timeout atau layanan tidak tersedia).
Sesi atau shift yang ditolak server bukan alasan untuk memakai data lama.
Jika pembayaran sudah dikirim sebelum respons hilang, jangan masukkan ke antrean
sebagai transaksi baru. Tunggu server bisa dihubungi, lalu pilih **Periksa pembayaran**.

Tunai serta QRIS yang sudah diperiksa kasir dapat dicatat di HP. Untuk QRIS, cocokkan
merchant dan dana masuk melalui layanan pembayaran sebelum menekan **Sudah Diperiksa**.
Jika dana belum dapat dipastikan, tunda konfirmasi. **Tersimpan di HP, belum masuk
laporan** berarti data masih lokal dan belum ada nomor atau struk resmi. Buka dan
tutup toko memerlukan koneksi.

Periksa tanggal laporan saat melewati tengah malam. Pada kios, waktu resmi ditetapkan
saat koordinator pertama kali menerima penjualan. Penundaan sebelum diterima dapat
menggeser tanggal WITA. Penundaan proyeksi sesudah diterima tidak mengubah tanggal itu.

Saat jaringan kembali, aplikasi mengirim antrean dari halaman mana pun dengan akun dan
cabang yang sama. Jika aplikasi ditutup atau ditangguhkan, buka kembali saat online. Jangan
hapus data browser, tutup shift dari perangkat lain, atau buat transaksi pengganti sebelum
antrean tiap HP diperiksa. **Perlu diperiksa** berarti server menolak
transaksi lama, misalnya karena shift, harga, atau stok berubah; catatan di HP tetap ada.
**Periksa pembayaran** mengulang ID dan data semula, bukan membuat penjualan baru.
Jika koordinator mengonfirmasi penolakan untuk ID itu, catatan dipindahkan ke
**Perlu diperiksa**, bukan ke laporan. Cocokkan uang tunai atau bukti QRIS dengan riwayat
bersama pemilik; jangan menagih ulang. Bila penyimpanan HP gagal, pilih **Simpan untuk
diperiksa** setelah ruang tersedia: ini hanya menyimpan catatan, tidak mengirim pembayaran.
Untuk pembayaran dari versi lama tanpa revisi keranjang, periksa isi keranjang setelah
retry: draf dipertahankan karena isinya saja tidak membuktikan pesanan itu sama.
Status sinkronisasi koordinator hanya menghitung peristiwa yang sudah diterima cabang
dan masih menunggu D1. Status itu tidak mencakup catatan lokal pada HP. Jika D1 belum
tersedia, transaksi yang sudah diterima koordinator tetap sah dan laporan menyusul.

### Uji pesanan kios sebelum rilis

Gunakan akun dan transaksi uji di lingkungan terisolasi.

1. Putuskan koneksi HP A setelah shift dibuka. Catat satu pembayaran, buka
   **Kasir → Antrean → Diproses**, lalu tandai selesai. Muat ulang dan buka tab
   **Selesai** untuk memeriksa statusnya di HP A. HP B belum dapat melihat transaksi itu.
2. Sambungkan HP A dengan akun dan cabang semula. Saat proyeksi D1 tertunda,
   periksa daftar pada HP B di cabang yang sama. Pesanan yang sudah selesai
   tidak boleh memerlukan peracikan ulang. Buka tab **Selesai** di Antrean.
3. Setelah proyeksi, cocokkan satu nomor, satu struk, satu pengurangan stok dan
   satu kartu di **Antrean → Selesai**. Periksa akun berbeda pada HP A untuk
   memastikan transaksi lokal tidak ikut terbaca. Pastikan cabang lain tidak
   menerima data. Ulangi dengan balasan terputus dan satu transaksi ditolak.
4. Catat hasil per HP. Periksa **Perlu diperiksa** di Kasir sebelum menutup shift.

### Catat dan salinan struk saat offline

Buka **Catat** saat online dengan akun serta cabang yang akan dipakai. Mode lokal
hanya menyiapkan akun kasir/pemilik yang sudah diizinkan Catat tanpa PIN sementara.
Sesi dan salinan berlaku paling lama 30 menit sejak halaman berhasil dibuka online
atau sampai sesi berakhir, mana yang lebih dahulu. Untuk menyimpan catatan baru
offline, HP juga harus pernah membaca shift yang sedang buka.

Label **Belum tersinkron** berarti catatan ada di HP dan belum menjadi baris laporan.
Jangan isi catatan yang sama lagi. Saat online, antrean memakai ID catatan semula,
akun, cabang, dan shift yang sama. Jika shift sudah tutup atau berubah sebelum server
menerima catatan, antrean ditandai **Perlu diperiksa**; cocokkan kas bersama pemilik.
Jangan menghapus data browser sebelum semua catatan selesai diperiksa.

Untuk shift yang dikelola koordinator, Catat tunai yang sudah diterima menghitung
kas fisik saat tutup shift, meski laporan D1 masih tertinggal. Catat bukan penjualan
POS. Jika pemeriksaan D1 tidak tersedia dan catatan masih di HP, belum ada
konfirmasi koordinator. Jangan tutup shift sebelum memeriksa antrean semua HP.

Buka **Riwayat Pesanan** saat online untuk menyiapkan hingga 50 struk terkonfirmasi
dari halaman pertama tanpa filter. Saat offline, buka Riwayat Pesanan atau tautan
**Riwayat struk offline** (`/offline/struk`). Hanya salinan struk yang punya snapshot
transaksi valid yang dapat dilihat atau dicetak ulang. Salinan tidak mencakup penjualan yang belum
masuk server, dan tidak memperlihatkan edit, penghapusan, atau transaksi yang lebih
baru sampai Riwayat dimuat ulang saat online. Riwayat keuangan lengkap, edit, hapus,
dan struk lama tanpa snapshot tetap memerlukan internet.
Jika halaman berhenti di **Menyiapkan riwayat struk di HP ini**, pilih **Muat ulang
riwayat struk**. Jangan hapus data browser untuk mencoba memulihkan halaman.

### Baseline Free Tier tanpa query tambahan ke D1

1. Verifikasi akun Cloudflare yang melayani masing-masing cabang dan versi yang
   benar-benar aktif. Jika dua cabang berbagi satu akun, keduanya berbagi kuota.
2. Catat `rows read` dan `rows written` dari **D1 Metrics → Row Metrics** untuk
   seluruh database di akun, per hari UTC. Gunakan tujuh hari lengkap; batas harian
   kembali ke nol pada 00:00 UTC (08:00 WITA). Gunakan rincian per database untuk
   atribusi cabang, bukan sebagai batas kuota tersendiri.
3. Catat penyimpanan Durable Objects dan R2 secara terpisah dalam byte, dari
   dashboard masing-masing. Untuk permintaan berkala, ambil sampel dari Analytics
   pada jendela yang sama. Jumlah request bukan biaya D1; isi baris terukur hanya
   jika tersedia. Jangan ubah interval sebelum terbukti berdampak.
4. Simpan ringkasan lokal di luar git. Jalankan
   `node scripts/free-tier-baseline.mjs <metrik.json>`. Nilai yang tidak diketahui
   dihilangkan, bukan diisi nol. Skrip tidak mengakses jaringan atau database.
   Gunakan `node --test scripts/free-tier-baseline.test.mjs` untuk fixture sintetis.

Bentuk masukan (angka contoh, bukan metrik produksi):

```json
{
	"throughUtc": "2026-12-13",
	"branchAccounts": { "samarinda": "A", "balikpapan": "B", "berau": "C" },
	"accounts": [
		{
			"label": "A",
			"days": [
				{ "utcDate": "2026-12-12", "doStoredBytes": 42000, "r2StoredBytes": 160000 },
				{
					"utcDate": "2026-12-13",
					"d1RowsRead": 1900,
					"d1RowsWritten": 400,
					"doStoredBytes": 44000,
					"r2StoredBytes": 175000
				}
			],
			"periodicRequests": [{ "endpoint": "/api/antrean", "requests": 15 }]
		}
	]
}
```

Untuk tanggal yang sama, gabungkan seluruh metrik dalam satu baris `days`.
Jika data belum lengkap, puncak yang ditampilkan hanya puncak **yang teramati**.
Panduan resmi: [D1](https://developers.cloudflare.com/d1/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
dan [R2](https://developers.cloudflare.com/r2/pricing/).

### Beranda dan Laporan saat offline

Kedua halaman menampilkan salinan ringkasan terakhir yang berhasil dimuat saat online,
beserta waktu pengambilan dan periodenya. Di Laporan, hanya periode terakhir yang tersimpan;
ubah filter saat online. Salinan hanya berlaku untuk akun, cabang, dan sesi yang sama,
maksimal 30 menit untuk kasir dan 24 jam untuk pemilik, tanpa melebihi masa berlaku sesi.
Halaman yang dikunci PIN tidak menyimpan salinan untuk kasir, walaupun sudah dibuka sementara.
Jika salinan tidak tersedia, halaman menjelaskannya tanpa menampilkan saldo nol.

Tunai dan QRIS yang masih antre di HP ini ditampilkan terpisah. Beranda hanya menghitung shift yang
terakhir dikonfirmasi terbuka dan tanggal salinannya; Laporan memakai periode salinan.
Perkiraan gabungan hanya tersedia bila semua transaksi yang dihitung dibuat setelah salinan
diambil dan belum pernah dicoba kirim. Transaksi yang perlu diperiksa tidak menambah
perkiraan. Transaksi yang sudah dikonfirmasi keluar dari hitungan lokal; muat data terbaru
untuk melihat hasil proyeksi server. Tidak ada penghitungan ulang pajak atau laba saat offline.

## 1. Backup tiga D1 aktif

Simpan inventaris tepercaya di luar repo dan workspace. Schema JSON
`zatiaraspos-d1-active-inventory-v1` memiliki `branches` dengan tepat tiga key:
`samarinda`, `balikpapan`, dan `berau`. Setiap cabang berisi `account_id`, `database_id`,
`token_env_file` (path absolut ke file env di luar workspace), dan `token_env_key`
(`CLOUDFLARE_API_TOKEN` atau `BRANCH_CF_TOKEN_<CABANG>`). Jangan isi nilai token dalam
inventaris. Cocokkan inventaris dengan binding D1 pada Worker aktif sebelum menambah atau
mengubah tujuan. Nama database diturunkan dari cabang (`zatiaraspos-<cabang>`).

```powershell
rtk pnpm d1:backup -- --active-inventory "<ABSOLUTE_INVENTORY.json>" --output-dir "<ABSOLUTE_PATH_OUTSIDE_WORKSPACE>"
rtk pnpm d1:backup -- --active-inventory "<ABSOLUTE_INVENTORY.json>" --verify-manifest "<output-dir>\<run-id>\manifest.sha256.json"
```

Ekspor hanya berjalan setelah ketiga identitas D1 terverifikasi. `COMPLETE` berarti ketiga
file SQL dan manifest v2 lulus pembacaan ulang dan SHA-256. Ekspor berturutan saat kasir
aktif bukan snapshot atomik lintas cabang, dan tidak mencakup R2 atau antrean Durable Object.
Simpan inventaris yang sesuai dengan backup untuk verifikasi tanpa kredensial Cloudflare.

Sesudah shift tutup, jalankan workflow **Deploy** dengan `target=branch-account-staging`
dan `branch_backup_readiness_check=true`. Mode baca-saja memakai probe privat yang sudah
ada, bukan men-deploy aplikasi. Hanya bukti shift tertutup dan antrean koordinator nol
berstatus terverifikasi. Respons `503`, gangguan jaringan, atau respons tanpa marker
adalah **belum terverifikasi**, bukan jumlah antrean. Untuk angka persis, pemilik membuka
**Pengaturan → Kelola usaha → Status dan sinkron kasir → Periksa status** di setiap cabang.
Cek antrean HP terpisah. Status pada satu waktu tidak mengesahkan backup dari waktu lain;
catat waktu pemeriksaan dan backup, dan jangan mengklaim cakupan antrean dari manifest SQL.

`--legacy-source --env-file <file>` hanya untuk mengekspor tiga database lama dari
`wrangler.pages.jsonc`, bukan backup transaksi baru. Untuk manifest lama (v1), verifikasi
tanpa `--active-inventory`.

## 2. Restore

[Prosedur restore dan latihan pemulihan](OPERATOR-RUNBOOK-D1.md#2-restore)

### 2.5 Restore sungguhan

[Batas restore produksi](OPERATOR-RUNBOOK-D1.md#25-restore-sungguhan)

## 3. Migrasi skema

[Prosedur migrasi dan verifikasi skema](OPERATOR-RUNBOOK-D1.md#3-migrasi-skema)

### 3.1 Kesehatan data sebelum migrasi enforcement

[Pemeriksaan kesehatan data](OPERATOR-RUNBOOK-D1.md#31-kesehatan-data-sebelum-migrasi-enforcement)

### 3.2 Migrasi 0045: FK `transaksi_kasir` → `buku_kas` (Fase 1)

[Prosedur migrasi 0045](OPERATOR-RUNBOOK-D1.md#32-migrasi-0045-fk-transaksi_kasir--buku_kas-fase-1)

## 4. Deploy aplikasi

[Prosedur deploy aplikasi](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#4-deploy-aplikasi)

## 4a. Staging

[Lingkungan staging](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#4a-staging)

## 5. Smoke per cabang

[Pemeriksaan pascarilis per cabang](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#5-smoke-per-cabang)

## 6. Pemicu stop/rollback

[Pemicu penghentian dan rollback](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#6-pemicu-stoprollback)

## 7. Monitoring stok per cabang

[Pemantauan stok dan rekonsiliasi](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#7-monitoring-stok-per-cabang)

## 8. Antrean pada backend lintas akun

[Antrean dan notifikasi lintas akun](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#8-antrean-pada-backend-lintas-akun)

## 8a. Pemantauan dan pemeliharaan

[Pemantauan proyeksi dan alarm pemeliharaan](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#8a-pemantauan-dan-pemeliharaan)

## 8b. Pembaruan aplikasi PWA setelah deploy

[Pembaruan PWA](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#8b-pembaruan-aplikasi-pwa-setelah-deploy)

## 9. Pembersihan data uji

[Prosedur pembersihan data uji](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#9-pembersihan-data-uji)

## 10. Rotasi kredensial

[Prosedur rotasi kredensial](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#10-rotasi-kredensial)

## 11. Pesanan web (zatiarasjuice) di tab Masuk

[Pesanan web, foto produk, dan menu publik](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#11-pesanan-web-zatiarasjuice-di-tab-masuk)
