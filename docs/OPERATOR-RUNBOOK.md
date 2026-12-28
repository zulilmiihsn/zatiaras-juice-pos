# Runbook Operator — ZatiarasPOS

[Indeks](README.md) · [Panduan kasir](PANDUAN-KASIR.md) · [Arsitektur](ARSITEKTUR.md)

Gunakan prosedur lintas akun untuk operasi rutin. Pastikan identitas akun, cabang,
versi aktif, dan lingkungan sebelum bertindak. Jalankan operasi rilis dari revisi
bersih yang sesuai dengan artefak CI. Simpan kredensial dan inventaris di luar repo.

- **Transaksi tidak muncul** — periksa HP, jurnal koordinator, lalu D1 di §0. Untuk
  mencocokkan transaksi yang benar-benar terjadi, gunakan §5.
- **Backup dan pemulihan** — gunakan §1 untuk D1 aktif serta §2.5 untuk batas restore.
  §2.1–2.3 mencatat latihan dengan perkakas lama. §2.4 khusus peralihan awal.
- **Perubahan skema dan aplikasi** — gunakan §3 dan §4. Pilih jalur rilis sesuai
  status shift. Jika pemeriksaan gagal, lihat §6.
- **Stok dan notifikasi** — lihat §7–8. Untuk pesanan web dan foto, gunakan §11.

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

### 2.1 Baseline sumber lama untuk latihan

Perintah baseline/restore di bagian ini masih mengacu ke inventaris legacy. Jangan
menggunakannya pada tiga D1 aktif sebelum alur pemulihan lintas akun diuji.

Ambil segera setelah backup, saat tidak ada transaksi. Alat ini hanya membaca dan gagal
tertutup bila ada penulisan di antara backup dan capture.

```powershell
node scripts/d1-live-baseline.mjs --shard <BINDING> --backup-manifest <manifest> --output <eksternal\baseline-x.json> --env-file .env
```

Catat SHA-256 yang dicetak di tempat terpisah. Nilai itu dipakai sebagai
`--expect-baseline-sha256`; jangan menghitung ulang dari file baseline.

### 2.2 Drill lokal (tanpa menyentuh produksi)

```powershell
pnpm d1:restore:drill --file "<output-dir>\<run-id>\db_samarinda_group.sql" --shard DB_SAMARINDA_GROUP --expect-baseline "<baseline-samarinda.json>" --expect-baseline-sha256 <SHA>
```

Ulangi untuk `db_balikpapan_group.sql` dan `db_berau_group.sql`. Tambahkan `--d1` untuk
menguji di workerd disposable. Backup lama memerlukan `--expect-migration <nama.sql>`.

### 2.3 Latihan pemulihan sementara

Untuk staging lintas akun, gunakan mode `branch_restore=true` dari workflow Deploy
dengan artefak yang sesuai. Verifikasi tujuan sementara, identitas ketiga akun,
nama dan ID database, serta pemisahan dari jalur kasir. Periksa hasil perbandingan
struktur dan isi tabel, bukti pembersihan, dan status setiap target.

Latihan lama dengan `scripts/d1-live-baseline.mjs` menggunakan target berawalan
`zatiaraspos-drill-` dan konfigurasi khusus. Jangan memakai jalur ini untuk memulihkan
D1 produksi lintas akun. Waktu latihan lama 15–23 detik per shard hanya berlaku
pada pengujian tersebut. Target pemulihan satu jam belum membuktikan waktu pemulihan
produksi. Cakupan SQL berhenti pada snapshot yang berhasil diverifikasi.

### 2.4 Peralihan awal tiga cabang dalam satu jendela

> **Khusus peralihan awal.** Bagian ini merekam urutan dari sistem lama menuju tiga
> akun. Untuk pembaruan cabang yang sudah melayani transaksi, langsung ke §4.
> Jangan mengulang persiapan target kosong, aktivasi, atau pembukaan jalur lama.

Pengujian boleh bertahap, tetapi produksi tidak memakai pilot. Samarinda, Balikpapan, dan Berau
beralih dalam satu jendela dan dibuka bersama setelah seluruh pemeriksaan lulus. D1 tujuan tidak
menerima trafik kasir selama persiapan. Mode `branch_production_d1_prepare=true` pada workflow **Deploy** target
`branch-account-staging` hanya menyiapkan tujuan kosong `zatiaraspos-samarinda`,
`zatiaraspos-balikpapan`, dan `zatiaraspos-berau` di akun yang diverifikasi via inventori.
Mode itu tidak memasang binding, mengimpor data, menjalankan migrasi, atau memindahkan URL.
`branch_production_d1_check=true` memeriksa ulang ketiganya tanpa membuat database baru.
Gunakan `branch_production_candidate=true` untuk menyiapkan tiga backend dan gateway kandidat
pada hostname `workers.dev` khusus, tanpa route produksi. Mode ini memerlukan secret khusus
`BRANCH_PRODUCTION_PREP_KEY` (32 byte acak dalam hex), hanya menerima D1 tujuan kosong, dan
menguji penolakan trafik sebelum menyatakan kandidat siap. Tidak ada binding R2 produksi atau
alarm pemeliharaan di tahap ini. Kandidat wajib `BRANCH_CUTOVER_STATE=paused` dan tidak bisa
langsung dibuka lewat konfigurasi kandidat. Pemasangan gateway pada URL kasir produksi yang
sama adalah pekerjaan cutover terpisah; jeda kandidat bukan pengganti penguncian jalur lama.
Jika izin atau slot Free gagal, hentikan dan periksa inventori; jangan hapus database lain
untuk memberi ruang. Setelah pindah akun, gunakan inventaris backup aktif di §1. Untuk
backup sumber lama sebelum cutover, pilih `--legacy-source` secara eksplisit.

Sebelum jadwal, jalankan `branch_cutover_preflight=true`. Mode ini membaca identitas sumber,
jumlah shift, bucket R2, dan referensi deployment Pages aktif tanpa menulis data produksi.
Ini juga menguji jeda ingress pada hostname utama project Pages sementara. Relay terotorisasi
khusus uji memakai service binding ke gateway staging: cek autentikasi ketiga cabang, lalu
uji buka shift, penjualan, struk, retry, dan tutup shift dengan data sintetis Samarinda.
Project sementara tidak memiliki binding data dan dihapus setelah uji. Hasil ini tidak
membuktikan jalur langsung project `zatiaraspos`, TLS alias preview, atau akses R2 produksi.
Jika ada pemeriksaan yang belum terverifikasi, jangan menandai gate lulus.

Setelah URL kasir lama dijeda dan backup R2 terverifikasi, jalankan
`branch_production_storage_readonly=true`. Mode ini hanya menyiapkan Worker relay terpisah
pada bucket produksi `zatiaras-assets` di Samarinda. Ia membandingkan byte gambar produksi,
menguji penolakan akses lintas cabang dan penulisan, serta mengecek bahwa URL kasir tetap
jeda. Mode ini tidak menghubungkan gateway atau backend produksi baru, tidak menyalin
objek, dan tidak membuka layanan.

Setelah ketiga impor ekspor-balik lulus dan relay itu terverifikasi, jalankan
`branch_production_connect_paused=true`. Mode ini hanya menyambungkan backend kandidat
yang sudah tertutup ke D1 tujuan dan relay R2. Probe privat membuktikan pembacaan scoped
D1 dan R2, sementara login langsung maupun relay login tetap ditolak. Mode ini tidak
merilis Pages, mengaktifkan alarm maintenance, atau mengizinkan penjualan.

`branch_production_pages_paused=true` baru dijalankan setelah ketiga probe backend tertutup
lulus. Mode ini memasang gateway pada `https://zatiaraspos.pages.dev` menggunakan artefak
CI, tanpa binding D1/R2 di Pages. Dari URL yang sama, verifikasi login publik tetap `503`,
dan probe privat hanya bisa membaca status ketiga backend. Workflow merekam deployment
Pages lama di ringkasan run. Jika verifikasi gagal setelah upload, coba rollback hanya
bila versi aktif berasal dari rilis tersebut; bila rollback tidak terverifikasi, jangan
membuka atau mengulang deploy sebelum status diperiksa. Worker realtime lama tetap dijeda.

`branch_production_storage_writes=true` memerlukan gateway baru tetap dijeda dan ketiga
probe privat lulus. Mode ini hanya mengubah relay R2. Uji baca-tulis memakai objek sintetis
acak per cabang, menolak akses/penghapusan lintas cabang, lalu menghapus dan memverifikasi
hilangnya objek uji. Jika verifikasi gagal, kembalikan relay ke baca-saja; apabila workflow
melaporkan kebutuhan pembersihan manual, hapus hanya key fixture yang dicatat. Mode ini
tidak membuka akses kasir atau mengubah data D1.

`branch_production_operational_prep=true` memasang binding koordinator, kunci harga,
dan binding maintenance untuk setiap backend yang tetap tertutup. Probe privat memastikan
koordinator belum diinisialisasi, antrean proyeksi kosong, dan satu token katalog lolos
verifikasi tanda tangan. Probe tidak menerbitkan katalog, menginisialisasi stok/shift,
menyalakan alarm, atau mencatat transaksi. Uji penjualan dan sinkronisasi tetap memakai
fixture terisolasi, bukan data produksi.

Setelah operator mengonfirmasi stok yang akan dipakai koordinator dan cutoff POS sementara,
catat setiap cabang di luar repo. Jalankan `branch_activation_ack=STOCK_AND_CUTOFF_CONFIRMED`
hanya untuk aktivasi tertutup. Mode ini memverifikasi ketiga kandidat sebelum aktivasi,
lalu memakai use case aktivasi koordinator yang sama (katalog, stok, nomor awal, dan fence
D1). Setiap cabang harus berakhir dengan shift tertutup dan antrean nol. Halaman Pages
berstatus jeda sebelum dan sesudah; alarm belum dinyalakan. Jika terhenti, jangan hapus
fence atau membuka satu cabang; periksa status D1 dan koordinator sebelum memutuskan retry
atau rollback. Pembukaan publik adalah tahap terpisah.

`branch_public_open_ack=ACTIVATION_STOCK_CUTOFF_CONFIRMED` hanya digunakan setelah seluruh
aktivasi lulus dan penyerahan POS sementara dicatat. Workflow lebih dulu membuktikan D1
sudah dipagari dan ketiga backend siap melayani relay ketika Pages masih dijeda. Satu
upload Pages membuka URL yang sama bagi semua cabang. Jika verifikasi URL gagal setelah
upload, rollback hanya ke **gateway cabang yang dijeda**, bukan POS lama. Jika ada trafik
saat itu, pertahankan otoritas D1/DO baru dan lakukan rekonsiliasi; jangan mengandalkan
rollback Pages untuk membatalkan transaksi. Mulai alarm maintenance hanya setelah gateway
publik terverifikasi. Kegagalan alarm dilaporkan tanpa membatalkan pembukaan atau penjualan.

Catat bukti per cabang di luar repo dan jangan isi kolom sebagai lulus tanpa hasil:

| Cabang     | Shift tutup / antrean HP dan DO kosong | Rekap POS sementara cocok | Backup + baseline | Paritas kas, stok, struk, nomor |
| ---------- | -------------------------------------- | ------------------------- | ----------------- | ------------------------------- |
| Samarinda  |                                        |                           |                   |                                 |
| Balikpapan |                                        |                           |                   |                                 |
| Berau      |                                        |                           |                   |                                 |

Sebelum membekukan penulisan, siapkan folder backup di luar repo dengan izin akses terbatas
serta salinan pada media terpisah. Simpan ID rollback Pages yang sudah diperiksa ulang,
konfigurasi binding, dan checksum backup bersama bukti operator; jangan simpan secret.

1. **Bekukan ketiga sumber:** hentikan penerimaan transaksi baru, selesaikan shift dan kuras
   antrean koordinator serta setiap HP. Cocokkan penjualan dari POS sementara secara terpisah;
   jangan impor ulang tanpa memeriksa duplikasi. Setelah itu blokir penulisan pada semua jalur
   lama, termasuk endpoint dan pekerjaan terjadwal yang bisa menghasilkan transaksi. Catat
   waktu, akun dan ID D1 sumber/tujuan, rute aktif, serta identitas backup. Hentikan cutover
   jika satu cabang masih menerima penulisan atau tidak bisa membuktikan antrean kosong.
   Kandidat pagar lama memakai `LEGACY_CUTOVER_STATE=paused` pada **Pages dan Worker realtime**
   secara terpisah. Pages menolak request dinamis sebelum dispatch, sementara Worker realtime
   melewati Cron yang dapat menulis D1. Setelah rilis pagar yang terverifikasi, buktikan penolakan
   dari URL lama dan versi Worker yang aktif. Tunggu request yang sudah terlanjur berjalan dan
   pastikan penulis eksternal, alarm kios bila aktif, serta pekerjaan operator berhenti. Pagar HTTP
   dan Cron saja tidak memblokir kredensial API D1 atau pekerjaan yang sudah berjalan.
2. **Backup dan baseline:** jalankan §1 dan §2.1. Simpan manifest, hash baseline, dan SQL
   di luar repo. Ekspor arsip R2 yang relevan secara terpisah dan verifikasi bisa dibaca;
   dump D1 tidak mencakup arsip maupun antrean Durable Object.
3. **Uji restore:** jalankan §2.2 termasuk `--d1`, lalu §2.3 di akun tujuan tanpa rute kasir.
   Cocokkan jumlah dan hash tabel, stok, buku kas, nomor pesanan, struk, serta shift tertutup.
   Gunakan inventori D1 tujuan yang eksplisit; identifikasi ulang akun dan ID sebelum impor.
   Jangan lanjut jika target sementara, manifest, arsip, atau paritas belum terverifikasi.
4. **Satu penulis, satu pelepasan:** pasang seluruh tujuan pada gateway dalam keadaan jeda,
   verifikasi rute dan backend yang tepat untuk ketiga cabang, lalu buka gateway sekaligus hanya
   jika semuanya lulus. Pastikan jalur langsung maupun lama tak bisa menerima penjualan.
   Observasi versi aktif dari URL produksi dan simpan bukti penjualan, struk, stok, dan
   sinkronisasi D1 pertama tiap cabang. Bila pemeriksaan gagal, pertahankan jeda; jangan buka
   sebagian cabang.

**Rollback sebelum ada penulisan bisnis di tujuan:** tutup akses tulis tujuan dan buktikan
antrean koordinator tujuan kosong serta tidak ada perubahan bisnis sejak baseline. Kembalikan
rute ke sumber, verifikasi login dan stok, lalu buka penulisan sumber. Jangan membuka dua sisi.

**Rollback setelah ada penulisan bisnis di tujuan atau statusnya belum pasti:** jangan sekadar
mengganti rute atau memulihkan dump lama. Bekukan kedua sisi, simpan bukti dan backup tujuan,
kuras antrean jika aman, lalu rekonsiliasi transaksi, stok, shift, nomor pesanan, struk, dan
arsip sejak cutover. Uji pemulihan perubahan itu pada salinan dan verifikasi idempotensi sebelum
membuka satu sisi saja. Jika paritas belum terbukti, pertahankan penutupan dan eskalasi. Jangan
melepas pagar database atau mereset Durable Object untuk memaksa rollback.

#### Latihan cutover dan rollback tanpa gangguan kasir

Jangan menjalankan rollback mode kios pada koordinator staging yang masih dipakai
untuk pengujian kasir. Rollback menandai kebijakan `rolled-back`; aktivasi ulang menolak snapshot yang
sama. Untuk latihan live, sediakan D1 sementara dan namespace koordinator baru, gunakan data
sintetis serta rute uji terpisah, lalu cocokkan ID akun/resource sebelum membuat perubahan.
Jangan jalankan latihan ini melalui gateway kasir yang sedang melayani transaksi.

- **Bukti lokal:** `pnpm test:shift-workerd` mensimulasikan batas D1, membuktikan rollback
  menolak antrean yang belum terproyeksi, lalu memverifikasi sinkronisasi dan pembukaan
  kembali jalur lama di Workerd. `pnpm test:branch-account-compiled` juga memakai tiga D1
  disposable untuk latihan Balikpapan: pagar di sumber, replay snapshot ke backend tujuan,
  satu transaksi melalui gateway, antrean kosong, lalu paritas snapshot tujuan pada salinan
  rollback sebelum jalur lama dibuka di salinan saja. Ini latihan lokal, bukan bukti
  perpindahan rute atau backup produksi di Cloudflare.
- **Latihan rute live:** mode `branch_route_drill=true` memindahkan satu gateway khusus
  latihan dari service binding lokal ke backend lintas akun dan kembali lagi. Fase jeda
  harus teramati dari URL latihan yang sama. Worker sementara tidak punya D1, R2, atau sesi
  pengguna, dan dibersihkan setelah latihan. Hasil ini membuktikan rute, bukan migrasi data.
- **Bukti live yang masih diperlukan:** uji satu cabang pada resource sementara dari backup
  dan baseline awal. Setelah aktivasi tujuan, buktikan sumber tidak menerima penjualan;
  kirim satu transaksi sintetis dua kali di tujuan, tutup shift, dan verifikasi D1, stok, struk,
  nomor pesanan, serta status antrean. Rollback setelah transaksi memerlukan rekonsiliasi ke
  salinan sumber. Buka kembali hanya satu jalur setelah saldo dan jumlah transaksi cocok.
- **Pemeliharaan:** respons aktivasi alarm saat deploy membuktikan jadwal tersimpan, bukan
  pekerjaan selesai. Cek event `[audit-maintenance]` dan hasil audit/retensi per backend pada
  tick pertama sebelum menilai pemeliharaan staging lulus.

### 2.5 Restore sungguhan

Jangan pakai `d1:restore --live`, `rollback-migration --live`, atau CLI arsip dari
checkout lama untuk D1 aktif tiga akun: konfigurasi bawaan masih menunjuk shard legacy.
Restore penuh produksi memerlukan prosedur terpisah yang membuktikan identitas akun dan
D1 tujuan, membekukan penulis/koordinator yang relevan, dan melindungi transaksi setelah snapshot.

Untuk arsip JSON, pakai `node scripts/restore-archive.mjs --file <archive.json> --dry-run`.
Apply yang tersedia hanya untuk Workerd lokal dengan skema mutakhir dan `--expect-sha256`
yang disetujui. `--remote --apply` ditolak; kompatibilitas CLI dengan `0051` tidak berarti
jalur restore produksi sudah disertifikasi.

## 3. Migrasi skema

Periksa migrasi setiap D1 aktif melalui `d1_migrations` dan cocokkan seluruh urutan
dengan [jurnal](../drizzle/meta/_journal.json) serta [manifest](../drizzle/meta/manifest.json)
dari revisi yang akan dirilis. Jangan mengasumsikan nomor terakhir ketiga target sama.
Pisahkan penerapan migrasi produksi dari deploy aplikasi.

- `0048`–`0050` mengatur peralihan shift dan pembatasan penulis persediaan.
- `0051`–`0055` mencakup baris restore, indeks, proyeksi kebijakan stok dan rekonsiliasi.
- [0056](../drizzle/0056_pos_impor_supabase.sql) melacak asal transaksi impor lama
  dan menjaga aturan mutasi. Keberadaan tabel tidak membuktikan impor sudah dijalankan.
- [0057](../drizzle/0057_kiosk_catalog_projection.sql) mengizinkan proyeksi katalog
  dari koordinator, termasuk penonaktifan produk. Penghapusan fisik tetap diblokir.
- [0058](../drizzle/0058_kiosk_product_photo.sql) mempertahankan aturan 0057 dan
  membuka pengecualian khusus untuk foto produk (§11).
- [0059](../drizzle/0059_antrean_laporan_indexes.sql) menambah indeks pesanan POS
  selesai dan transaksi manual per tanggal WITA. Riwayat transaksi tetap utuh.

### Pemeriksaan sebelum 0057 dan 0058

Baca riwayat lengkap dan definisi trigger pada setiap target. Nomor 0057 pernah
dipakai oleh dua berkas berbeda. Cocokkan **nama lengkap** dan urutannya.

```sql
SELECT id, name FROM d1_migrations ORDER BY id;
SELECT name, sql FROM sqlite_master
WHERE type = 'trigger'
  AND name IN ('kiosk_inventory_produk_insert', 'kiosk_inventory_produk_update');
```

Jika seluruh riwayat cocok dengan awal jurnal dan trigger sesuai dengan revisi itu,
gunakan urutan berikut dalam prosedur verifikasi di bawah.

| Migrasi terakhir                    | Langkah untuk pasangan ini                                  |
| ----------------------------------- | ----------------------------------------------------------- |
| `0056_pos_impor_supabase.sql`       | Terapkan 0057 katalog, verifikasi hasilnya, lalu 0058 foto. |
| `0057_kiosk_catalog_projection.sql` | Terapkan hanya 0058 foto.                                   |
| `0058_kiosk_product_photo.sql`      | Verifikasi kedua trigger. Jangan mengulang migrasi.         |

**Hentikan migrasi** jika riwayat memuat versi lama `0057_kiosk_product_photo.sql`,
ada entri yang berbeda, atau definisi trigger tidak cocok. Simpan hasil pemeriksaan,
verifikasi backup, dan uji rekonsiliasi pada salinan terisolasi sebelum melanjutkan.
Jangan mengganti nama entri riwayat, memalsukan checksum, atau melompati 0057 katalog.
Validasi lokal berkas migrasi tidak membaca riwayat D1 target.

### Edit resep pada cabang terkoordinasi (0060)

Terapkan migrasi 0060 setelah 0059 di setiap D1 sebelum merilis Worker yang menerima perubahan resep. Pastikan seluruh shift tertutup, antrean perangkat dan koordinator kosong, serta backup terverifikasi. Periksa tiga trigger resep melalui dry-run dan pembacaan ulang ledger. Penulisan langsung tetap ditolak selama cabang terkoordinasi. Jika perlu mengembalikan Worker lama, tunggu semua proyeksi termasuk perubahan resep selesai terlebih dahulu. Pertahankan skema 0060 saat rollback aplikasi.

### Pemeriksaan indeks 0059

Sesudah memastikan 0057 katalog dan 0058 foto sesuai, periksa apakah
`0059_antrean_laporan_indexes.sql` sudah tercatat pada target. Jika sudah,
verifikasi kedua indeks tanpa mengulang migrasi. Jika belum, ikuti prosedur
di bawah. Uji dahulu pada salinan dengan volume yang mewakili cabang.
Pembuatan indeks membaca riwayat dan membutuhkan ruang serta kuota tulis.
Pantau juga biaya tulis saat pesanan selesai atau transaksi manual berubah.

```sql
SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'buku_kas'
  AND name IN ('idx_buku_kas_pos_done_recent', 'idx_buku_kas_manual_wita');
```

Cocokkan kedua definisi dengan 0059. Di staging, bandingkan jumlah Masuk,
Diproses, Selesai tujuh hari WITA dan omzet di batas tengah malam WITA sebelum
dan sesudah migrasi. Uji checkout dari satu perangkat dan lihat perubahan
angka Antrean di perangkat kedua tanpa memuat ulang. Jika aplikasi perlu
dikembalikan ke versi sebelumnya, kedua indeks dapat tetap terpasang.

### Prosedur verifikasi

1. Backup dan verifikasi (§1).
2. Tinjau isi SQL migrasi baru. Pastikan aditif atau punya rencana rollback.
3. Validasi urutan dan checksum semua migrasi terhadap `drizzle/meta` (tanpa menyentuh DB):
   ```powershell
   node scripts/migrate-production.mjs
   ```
   Tanpa `--apply` skrip hanya memvalidasi. `pnpm d1:migrate` menerapkan ke D1 lokal.
4. Untuk setiap D1 yang dituju, cocokkan inventaris aktif, shift tertutup, antrean HP
   dan koordinator kosong, serta urutan migrasi sebelumnya. Terapkan hanya migrasi
   tertunda yang disetujui dengan jalur sesuai target. SQL dan pencatatan migrasi harus
   berada dalam batch yang sama. Periksa hasil sebelum melanjutkan ke target berikutnya.
   Perintah `pnpm d1:migrate:live` dan `pnpm d1:migrate:staging` sudah dinonaktifkan.
5. Verifikasi tabel/kolom baru dengan `SELECT`/`PRAGMA table_info` per shard, dan pastikan
   `SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1` menunjuk migrasi terbaru.
6. Setelah 0058, cocokkan trigger insert dengan 0057 dan trigger update dengan 0058. Di staging, uji penonaktifan melalui katalog, pembaruan foto satu cabang,
   dan penolakan perubahan harga bersamaan dengan foto tanpa izin proyeksi.
7. Deploy aplikasi yang membutuhkan skema tersebut setelah verifikasi berhasil.

Jangan terapkan `wrangler d1 execute --file` yang tidak mencatat `d1_migrations` di batch
sama. Untuk rollback D1 aktif, ikuti prosedur khusus migrasi yang sudah diuji; jangan
menimpa penjualan baru dengan snapshot lama.

### 3.1 Kesehatan data sebelum migrasi enforcement

Wajib sebelum menambah constraint apa pun (FK, unique, check); lihat
[ADR 0003](adr/0003-foreign-keys.md). Perintah ini hanya membaca backup dan tidak menyentuh
produksi. Jalankan per shard terhadap file backup hasil §1:

```powershell
pnpm d1:health --file "<output-dir>\<run-id>\db_samarinda_group.sql" --shard DB_SAMARINDA_GROUP
```

Ulangi untuk `db_balikpapan_group.sql` (`DB_BALIKPAPAN_GROUP`) dan `db_berau_group.sql`
(`DB_BERAU_GROUP`). Perintah memeriksa setiap cabang pada shard itu: detail transaksi tanpa header
buku kas, mutasi bahan tanpa bahan induk, dan stok negatif.

- Exit 0 berarti pemeriksaan data ini bersih. Prasyarat rilis lain tetap berlaku.
- Exit 1: ada temuan. Hentikan. Perbaiki manual; dilarang dedup atau hapus otomatis.
- Exit 2: pemeriksaan tidak dapat dijalankan (argumen, file, atau skema dump). Bukan tanda bersih.
- Daftar temuan dibatasi 100 baris per jenis; bila terpotong, hasilnya diberi catatan.

### 3.2 Migrasi 0045: FK `transaksi_kasir` → `buku_kas` (Fase 1)

Menambah FK komposit `(cabang_id, buku_kas_id)` → `buku_kas(cabang_id, id)` tanpa cascade. Tabel
dibangun ulang, tetapi tidak ada baris yang diubah atau dibuang. Data yatim atau lintas cabang
menggagalkan seluruh migrasi: di D1 satu file dibatalkan utuh (tabel lama, indeks, dan catatan
`d1_migrations` tidak berubah), dan migrasi aman diulang. Pengaman hitung-baris menolak membuang
tabel lama bila salinan tidak lengkap.

Jika target belum mencatat 0045, ikuti urutan berikut.

1. Uji di lingkungan terisolasi dengan data yang diizinkan. Bandingkan jumlah baris
   dan hasil pemeriksaan foreign key sebelum dan sesudah migrasi.
2. Verifikasi backup, hasil pemeriksaan §3.1, dan identitas target. Gunakan jalur
   migrasi yang sesuai dengan §3. Hentikan proses pada kegagalan pertama.
3. Verifikasi tiap shard. Jumlah baris harus sama dengan sebelum migrasi.
   ```sql
   SELECT COUNT(*) FROM transaksi_kasir;
   SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list('transaksi_kasir');
   SELECT * FROM pragma_foreign_key_check;
   ```
   Daftar FK harus berisi dua baris ke `buku_kas` dengan `NO ACTION`, dan `foreign_key_check` kosong.

Bila gagal dengan `FOREIGN KEY constraint failed`, ada detail yatim atau lintas cabang.
`pnpm d1:health` menampilkan barisnya. Jangan dedup atau hapus otomatis. Koreksi yang bersifat
menambah (memulihkan header yang hilang) atau keputusan pemilik, lalu ulangi migrasi.

**Rollback.** `scripts/rollback-0045-transaksi-kasir-fk.sql` melepas FK dengan
membangun ulang tabel. Uji lebih dahulu pada salinan skema target, termasuk seluruh
trigger dari migrasi sesudahnya. Bekukan penulisan dan verifikasi backup serta
paritas data sebelum memutuskan rollback atau migrasi lanjutan.

### 3.3 Migrasi 0046: FK `bahan_mutasi` → `bahan` (Fase 2)

FK komposit per cabang tanpa cascade mempertahankan riwayat; penghapusan bahan yang memiliki
mutasi ditolak dengan 409. Sebelum migrasi, pastikan backup baru terverifikasi dan `d1:health`
bersih pada setiap shard. Bila ada orphan, berhenti dan minta keputusan pemilik; jangan hapus
atau perbaiki data otomatis. Perhitungkan kuota bersama sebelum drill atau impor data. Uji staging
terlebih dahulu dan minta persetujuan produksi terpisah.

Bandingkan seluruh isi `bahan_mutasi` sebelum dan sesudah, pastikan dua baris FK `NO ACTION`
ke `bahan`, kedua trigger rekonsiliasi tetap ada, dan `PRAGMA foreign_key_check` kosong per shard.
Uji juga penghapusan bahan tanpa riwayat dan penolakan bahan dengan riwayat pada data uji.

Jika rollback diperlukan, hentikan penulisan, buat backup terverifikasi, dan uji
`scripts/rollback-0046-bahan-mutasi-fk.sql` pada salinan sebelum menjalankannya per shard.
Bandingkan ulang seluruh baris dan trigger. Rollback tidak menghapus catatan `d1_migrations`;
rencanakan forward-fix secara terpisah dan jangan mengaktifkan kembali penulisan sampai verifikasi
selesai.

### 3.4 Migrasi 0052: hapus indeks path telemetri

`0052` hanya menghapus `idx_request_metrics_branch_path`. Kolom, baris, kebijakan
retensi, dan indeks monitoring `idx_request_metrics_branch_created` tetap. Halaman
indeks dapat dipakai ulang; jangan menganggap ukuran file D1 langsung mengecil.

Sebelum rilis: pastikan tidak ada konsumen eksternal yang mengandalkan indeks path,
verifikasi perubahan di D1 staging, dan ambil backup baru ketiga D1 aktif. Cek bahwa
`0051` adalah migrasi terakhir dan indeks path serta indeks waktu ada di setiap target.
Terapkan ke satu D1 aktif pada satu waktu; catat `0052` dalam `d1_migrations` di batch yang
sama. Verifikasi indeks path tidak ada, indeks waktu masih ada, monitoring berjalan, dan
hentikan rollout jika salah satu target gagal. Jangan arahkan migrasi ke shard legacy.

Jika indeks ternyata masih dibutuhkan, pulihkan lewat migrasi lanjutan yang menjalankan
`CREATE INDEX idx_request_metrics_branch_path ON request_metrics(cabang_id, path);`.
Jangan restore seluruh D1 atau hapus catatan `0052` hanya untuk mengembalikan indeks.

### 3.5 Migrasi 0053: hapus indeks duplikat ringkasan penjualan

`0053` hanya menghapus `idx_daily_sales_branch_date_range`. Indeks unik
`idx_daily_sales_branch_date` tetap melayani rentang tanggal dan menjaga satu ringkasan
per cabang/tanggal untuk upsert POS. Tidak ada perubahan baris atau kontrak laporan.

Sesudah `0052`, verifikasi kedua indeks mempunyai key `(cabang_id, tanggal_penjualan)` dan
indeks yang dipertahankan unik; uji laporan rentang tanggal dan upsert POS di D1 staging.
Gunakan backup baru dan verifikasi setiap target aktif. Bila perlu pulihkan indeks lewat
migrasi lanjutan, gunakan:

```sql
CREATE INDEX idx_daily_sales_branch_date_range
ON ringkasan_penjualan_harian(cabang_id, tanggal_penjualan);
```

## 4. Deploy aplikasi

1. Siapkan SHA release dan CI hijau pada SHA yang sama. Gunakan **Deploy** dari
   `main` dengan `target=branch-account-staging`,
   `staging_ref=main`, SHA dan `ci_run_id`. Verifikasi dengan
   `dry_run=true` sebelum menerapkan.
2. Untuk deploy staging tiga akun, jangan aktifkan opsi produksi. Jalankan smoke
   di staging (§5).
3. Untuk pembaruan produksi biasa, pilih `branch_production_candidate=refresh`.
   Verifikasi identitas ketiga D1, shift tertutup, dan antrean kosong di koordinator
   serta seluruh perangkat. Hentikan rilis bila bukti tidak lengkap. Saat shift
   aktif gunakan hanya jalur kompatibel dengan bukti staging menurut
   [ADR 0008](adr/0008-rilis-saat-shift-aktif.md).
4. Setelah refresh backend, jalankan `branch_production_pages_paused=refresh` dengan
   artefak **yang sama** untuk menyinkronkan aset Pages dalam mode buka. Backend baru
   bisa merujuk pada JS/CSS yang tidak ada di Pages lama meski `/login` HTTP 200. Mode
   refresh menolak artefak yang kehilangan aset rujukan backend dan membaca kembali
   hash aset publik sesudah deploy. Gunakan waktu sepi untuk pasangan deploy ini.
5. Catat versi backend/Pages sebelum dan sesudah rilis. Uji login browser dan pastikan
   `/pos` termuat tanpa aset hilang atau error JavaScript di tiga cabang. Pastikan
   aplikasi tidak lagi mengarahkan pengguna ke `/operasional`. Gateway dapat menolak
   permintaan tanpa sesi sebelum router memeriksa keberadaan halaman.

### Rilis produksi satu cabang (tanpa menyentuh Balikpapan)

Untuk merilis satu backend (`samarinda` atau `berau`) saat Balikpapan tetap beroperasi:

1. Publikasikan aset dual-versi pada Pages dengan `branch_production_candidate=single-pages:<CI baseline>`
   (dry-run dulu, lalu live). Langkah ini mempertahankan gateway/shell dan aset baseline sambil
   menggabungkan aset immutable kandidat; seluruh versi Worker diverifikasi tetap sebelum dan sesudah.
2. Jika skema tertinggal, periksa [skrip migrasi satu cabang](../scripts/apply-branch-d1-migration.mjs).
   Mode deploy satu cabang hanya menerima Samarinda atau Berau. Migrasi skema Balikpapan terbatas pada 0057–0060 dalam prosedur §3. Tetapkan `--branch`, `--active-inventory`
   dan `--migration` secara eksplisit. Tanpa `--apply`, skrip membaca status target
   untuk verifikasi. Nama berkas migrasi wajib diisi, tanpa nilai bawaan. Uji dan verifikasi backup, tutup shift dan periksa seluruh antrean.
   Terapkan satu file sesuai urutan dan baca kembali ledger sebelum melanjutkan.
3. Deploy satu Worker target dengan `branch_production_candidate=single:samarinda` atau `single:berau`.
   Langkah deploy hanya menerima token cabang target, memverifikasi seluruh aset immutable kandidat
   sudah aktif di Pages, dan memverifikasi versi Worker non-target serta deployment Pages tidak berubah.
   Rollback cukup mengembalikan versi Worker cabang target yang tercatat di ringkasan deploy.

Gunakan artefak CI utuh dengan inventori config dan migrasi terverifikasi, bukan build
parsial dari laptop. SHA deploy harus tetap HEAD ref yang dipilih. Jika harus rollback
update rutin, pulihkan versi Worker terdampak yang dicatat pada ringkasan deploy. Jangan
aktifkan penulis legacy, timpa D1 dari snapshot lama, atau rollback Pages untuk update
yang tidak menyentuh Pages.

## 4a. Staging

Alamat publik staging adalah **https://zatiaraspos-staging.pages.dev**. Pages hanya
meneruskan request ke `zpos-gateway-staging` lewat service binding; tidak memiliki D1
atau R2. Alamat `workers.dev` lama mengalihkan navigasi ke Pages. Browser memakai sesi
per origin, jadi login ulang saat berpindah alamat.

Gateway tetap melayani tiga Worker/D1 `zpos-{samarinda,balikpapan,berau}-staging`,
masing-masing di akun cabangnya. R2 `zpos-shared-assets-staging` terpisah dari bucket
produksi. Gunakan fixture sintetis, bukan akun atau data pelanggan produksi. Staging
masih berbagi kuota akun dengan produksi di cabang masing-masing.

Nama Pages lama dipakai ulang hanya sebagai pintu masuk. Worker realtime dan D1 staging
satu akun (`zatiaraspos-realtime-staging` dan `zatiaras-*-group-staging`) tetap dipensiunkan.
Jangan jalankan setup atau deploy legacy. Setelah deploy, periksa login, CSRF, aset dan
redirect; bila cutover URL perlu dibatalkan, rilis revert lewat CI untuk memulihkan origin
Worker sebelumnya tanpa mengubah data cabang.

## 5. Smoke per cabang

Gunakan data sintetis di **staging** untuk skenario yang mengubah data. Untuk
produksi gunakan pemeriksaan baca-saja pada transaksi nyata di bagian berikut.

Untuk cabang yang dikelola kios, uji **Buka/Tutup Sesi** dari dashboard pemilik.
Status dan tindakan harus dikonfirmasi oleh koordinator, walaupun laporan D1 masih
menyusul. Gunakan PIN toko jika diminta. Jangan menutup salinan shift di D1 atau
menghapus penanda alih jalur untuk mengatasi konflik. Jika PIN shift terlupa, pemilik
cabang memilih **Lupa PIN?** di modal yang sama, memverifikasi password akunnya, lalu
menetapkan PIN baru. Reset tidak membuka/tutup shift, tidak mengubah PIN halaman lain,
dan tidak membolehkan kasir melewati PIN. Jangan mengirim PIN/password lewat chat.

Login valid/invalid; kunci PIN; buka/tutup sesi; checkout tunai dan non-tunai (total,
kembalian, ledger, stok, ringkasan, struk); satu replay offline tanpa duplikat; void dan
ubah metode bayar; laporan dan pajak; realtime di dua browser; cetak struk di printer
yang dipakai cabang.

### Verifikasi transaksi nyata per cabang

Gunakan penjualan yang memang terjadi, bukan penjualan diagnostik di produksi. Cek
baris POS, nomor dan snapshot struk, detail, serta tautan ke shift yang sudah ditutup
secara baca-saja di D1 aktif cabang. Cek antrean koordinator lewat pemeriksaan kesiapan
backup. Catat tanggal, cabang, dan hasil tanpa membagikan isi struk atau data pelanggan.

Operator cabang mengonfirmasi struk fisik, kas, stok fisik, dan antrean offline di semua
HP; tidak ada bukti server yang menggantikan pemeriksaan itu. Cocokkan penjualan POS
sementara terhadap kas, struk, dan stok sebelum re-entry; jangan gandakan transaksi.
Jika tidak ada penjualan pasca-cutover, catat _belum bisa diverifikasi_, bukan _lulus_.

### Pemeriksaan struk

Untuk menghubungi pemesan, pilih **WhatsApp** pada kartu pesanan di Antrean.
Tautan membuka draf pesan berisi kode pesanan. Periksa tujuan dan isi sebelum mengirim.
Tombol muncul jika pelanggan mengisi nomor dan pesanan masih aktif di outlet tersebut.

Untuk pesanan web yang sudah diterima, pilih **Cetak struk** pada kartu di
**Antrean > Diproses**. Tombol yang sama tersedia di tab **Selesai** untuk
cetak ulang. Jika struk belum tersedia, muat ulang antrean setelah transaksi
selesai disinkronkan. Cetak memakai data yang tersimpan saat penjualan.

Di **Pengaturan > Pengaturan Printer > Tampilan Struk**, pilih ukuran kertas yang
sama dengan printer. 58 mm memakai area cetak 48 mm (384 titik), 80 mm memakai
72 mm (576 titik), untuk printer thermal 203 dpi. **Mode cetak Gambar** mengirim
seluruh struk sebagai satu gambar monokrom (Bluetooth/USB membutuhkan dukungan
raster ESC/POS). **Mode cetak Teks printer** memakai font bawaan printer dan hanya
mengirim logo sebagai gambar, sekitar 8× lebih sedikit data; huruf beraksen
dicetak tanpa aksen. Pilihan printer tersimpan otomatis di perangkat ini.
Samakan ukuran kertas pada aplikasi helper Android atau RawBT Print Server;
matikan penyesuaian ukuran yang mengubah skala gambar.
Izinkan akses jaringan lokal jika browser meminta izin untuk server printer.
Untuk Android, pilih aplikasi yang terpasang: **RawBT** atau **Helper print-intent**.
Konfigurasi lama tetap memakai print-intent sampai pilihan aplikasi diubah.

1. Cetak contoh dari aplikasi. Pastikan logo, nama/alamat panjang, topping,
   catatan, total Rp39.000, uang Rp50.000, dan kembalian Rp11.000 terbaca utuh.
   Blok **NOMOR PESANAN** menampilkan nomor resmi dalam angka besar, misalnya
   **007**. Nomor di atas 999 tetap utuh. Pada kios, pembayaran yang baru tersimpan
   di HP belum memiliki nomor resmi dan tombol cetak struk resmi belum tersedia.
2. Cetak transaksi tunai, non-tunai, dan cetak ulang. Nilai dan identitas toko
   pada cetak ulang tetap mengikuti snapshot transaksi.
3. Uji metode yang benar-benar dipakai cabang: Bluetooth BLE, USB, helper
   Android, atau server lokal. Bluetooth klasik memakai helper Android.
4. Putuskan koneksi saat uji cetak. Aplikasi harus berhenti menunggu dan
   menampilkan kegagalan. Periksa kertas sebelum mencoba lagi: pengiriman
   yang terputus mungkin sudah mencetak sebagian struk.

Server RawBT resmi memakai WebSocket pada port 40213 dengan paket ESC/POS
`intent:base64,...#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;`.
Endpoint HTTP `/print` bukan bagian protokol server ini.
Fallback alamat hanya terjadi sebelum data dikirim; kegagalan setelah pengiriman tidak diulang otomatis. Status
"terkirim" menyatakan penyerahan data, bukan konfirmasi bahwa kertas sudah
keluar. Tes browser memakai perangkat/server simulasi; penerimaan hardware
tetap memerlukan cetak fisik pada model printer cabang.

Rujukan protokol: [server RawBT resmi](https://github.com/402d/rawbt_ws_server/blob/master/src/server.php)
dan [RawbtPrintConnector](https://github.com/mike42/escpos-php/blob/development/src/Mike42/Escpos/PrintConnectors/RawbtPrintConnector.php).

### Pembayaran lambat atau respons terputus

Tekan konfirmasi sekali. Selama aplikasi memproses pembayaran, pertahankan halaman
dan tunggu hasil. Jika respons terputus, gunakan **Periksa pembayaran** dengan ID
dan isi semula. Jika aplikasi mengonfirmasi penyimpanan lokal, ikuti §0. Jangan
logout, menghapus data browser, atau membuat transaksi pengganti untuk mengatasi
koneksi. Cocokkan uang tunai atau bukti QRIS dengan riwayat bersama pemilik.

### Arsip berdasarkan periode

Di **Pengaturan Pemilik > Arsip**, pilih **Sepanjang [tahun]** atau **Rentang tanggal
sendiri**, lalu isi tanggal mulai dan akhir. Tahun berjalan berakhir pada hari ini;
kedua tanggal termasuk dalam rentang berdasarkan WITA, bukan zona waktu perangkat.
Tekan **Periksa Periode Arsip** untuk melihat jumlah transaksi/detail dan pesanan
Antrean yang belum selesai sebelum konfirmasi. Preview hanya membaca dan tidak
menjamin data tetap sama; server tetap memeriksa konflik saat apply.

Tutup sesi toko dan sinkronkan antrean offline seluruh perangkat cabang terlebih
dahulu. Hanya transaksi dalam rentang yang dipindahkan, setelah snapshot cloud
berhasil dibaca ulang dan diverifikasi. Rentang besar diproses per bagian; jangan
menghapus file unduhan. Jika terputus, pilih rentang yang sama untuk melanjutkan;
bila tidak ada transaksi aktif tersisa, bagian arsip rentang yang sama tersedia
untuk diunduh ulang. Arsip lama berbasis batas tahun tetap dapat dipulihkan.

#### Persiapan retensi arsip (tanpa penghapusan)

Gunakan backup R2 lengkap yang disimpan di luar bucket dan di luar workspace. Proses
`verify` mencocokkan byte salinan, checksum SHA-256, cabang, dan kontrak restore, lalu
menyimpan bukti pertama. `preview` memeriksa ulang salinan; 24 jam dihitung sejak bukti
itu dibuat, bukan sejak arsip dibuat atau diunduh.

```powershell
rtk pnpm r2:archive-retention verify "<ABSOLUTE_BACKUP_PATH>\manifest.r2.json"
rtk pnpm r2:archive-retention preview "<ABSOLUTE_BACKUP_PATH>\manifest.r2.json"
```

Manifest backup yang diterima berskema `zatiaraspos-r2-backup-v1` dan memerlukan `COMPLETE`
tanpa `FAILED.json`. Jangan edit manifest atau `archive-retention-proof.json`. Bukti lokal
ini hanya menandai arsip untuk review dan tidak menambah jadwal Windows atau Cloudflare.
Pembanding untuk smoke R2 staging membaca metadata sebelum dan sesudah membaca byte.
Key, ukuran, ETag, waktu modifikasi, dan SHA-256 harus cocok. Objek yang berubah atau
hilang, kegagalan baca, dan bukti sebelum 24 jam tidak menghasilkan kecocokan. Ini tetap
bukan izin menghapus: saat penghapusan diterapkan, versi juga harus terlindungi dari
pergantian **setelah** pemeriksaan terakhir, dan salinan terpisah harus masih dapat
dipulihkan.

**Jangan gunakan `DELETE` REST R2 dengan `If-Match` sebagai pengaman.** Pada uji bucket
staging, objek sintetis ditimpa dengan payload berukuran sama dan ETag berbeda. `DELETE`
dengan ETag lama mengembalikan HTTP 200 dan menghapus objek pengganti. Uji hanya memakai satu
key sintetis yang unik dan memastikan key tersebut tidak tersisa; produksi tidak disentuh.
Daftar [operasi kondisional R2 S3](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
juga tidak mencantumkan `DeleteObject`. Jangan menggantinya dengan pola `HEAD` lalu `DELETE`:
penulisan masih bisa terjadi di antaranya. Sebelum menambah hapus manual, buktikan bahwa
jalur penulisan dan penghapusan dikendalikan bersama dan tidak ada jalur tulis lain yang
bisa mengganti objek yang sedang diproses.

Untuk jalur aplikasi, snapshot baru dibuat dengan syarat atomik bahwa key belum ada.
Relay menolak overwrite, termasuk upload dengan byte yang sama, dan tetap melarang hapus
arsip. Tabrakan key membatalkan chunk tanpa menghapus detail transaksi dari D1. Perlindungan
ini tidak mengunci dashboard/API R2 bagi admin, tidak mencegah penggunaan ulang key setelah
objek dihapus di luar aplikasi, dan belum menjadi prosedur hapus manual. Saat perubahan ini
dirilis, perbarui relay R2 sebelum backend cabang agar backend dengan adapter tidak bergantung
pada relay lama yang masih mengizinkan overwrite.

Untuk relay produksi yang **sudah aktif**, jalankan **Deploy** dari artifact CI yang hijau
pada `main`, dengan `target=branch-account-staging` dan
`branch_production_storage_writes=harden`. Jalankan dry-run dahulu. Mode ini memeriksa kasir
`branch-open`, bucket dan mode relay, serta mencatat ID versi relay lama di ringkasan run
sebelum update. Mode ini tidak menulis atau menghapus objek R2, tidak mengganti secret,
dan tidak men-deploy Worker kasir, Pages, atau D1. Jika pemeriksaan sesudah deploy gagal
setelah versi berubah, cek kesehatan relay dan pulihkan versi sebelumnya di **Workers →
`zatiaraspos-storage` → Deployments**; jangan rollback gateway kasir atau mengaktifkan
penulis legacy. Jangan jalankan deploy relay lain bersamaan.

### Dashboard saat PWA dibuka kembali

Dashboard meminta data terbaru saat halaman kembali terlihat/fokus, dipulihkan browser,
koneksi internet kembali, atau koneksi realtime tersambung ulang. Event yang berdekatan
digabung; event saat refresh berjalan memicu pembacaan lanjutan, bukan dibuang. Refresh
ini membaca data, tidak mengulang transaksi. Saat offline, aktivasi tidak memaksa request;
jika refresh gagal, angka terakhir tetap dipertahankan dan kegagalan ditampilkan.
Jangan hapus cache/IndexedDB sebagai langkah pemulihan karena antrean offline harus utuh.

### Pemeriksaan akses kasir

Untuk memeriksa akses kasir, buka **Pengaturan > Riwayat**. Daftar pesanan POS
hari ini/7 hari dan detail/cetak ulang harus tersedia pada cabang kasir meskipun
halaman Catat atau Beranda dikunci. Buku kas manual, laporan admin, dan data cabang
lain tetap mengikuti izin sebelumnya. Kunci Pengaturan tetap melindungi halaman
konfigurasi (misalnya printer), sedangkan menu navigasi dan riwayat pesanan
operasional dapat dibuka kasir.

## 6. Pemicu stop/rollback

Checksum backup/artifact tidak cocok; schema berbeda antar shard; migrasi satu shard
gagal; login atau isolasi cabang gagal; selisih uang/pajak/stok/ringkasan/struk; replay
duplikat; event realtime lintas cabang.

## 7. Monitoring stok per cabang

- Diubah pemilik di `/pengaturan/pemilik/stok`. Tersedia untuk semua cabang; gate pilot
  `stock_feature_rollout` sudah dihapus (migrasi 0047).
- Sebelum menonaktifkan, pastikan antrean offline semua perangkat cabang kosong.
  Pada kios, koordinator menerima perubahan lalu memproyeksikannya ke D1. Jika ada
  penjualan lokal yang ditolak, ikuti status pemeriksaan di HP. Respons 428 terkait
  peninjauan kebijakan stok berlaku pada replay langsung yang memenuhi kondisi konflik.
- Mengaktifkan ulang wajib rekonsiliasi fisik di halaman yang sama sampai finalisasi.
- Jangan rollback ke versi aplikasi yang belum mengenal kebijakan stok selama ada cabang
  `ignored`.

## 8. Antrean pada backend lintas akun

- Pastikan skema event Antrean tersedia dan uji dengan dua sesi pada cabang yang
  sama. Di staging, periksa kartu **Diproses** setelah transaksi masuk D1. Periksa
  juga pemuatan ulang ketika browser kembali aktif atau jaringan tersambung.
- WebSocket memberi sinyal untuk memuat ulang data. Feed menggunakan cursor dan
  registry perangkat di D1 cabang. Suara memerlukan izin dan kondisi browser yang
  mendukung. Pembayaran harus diperiksa terpisah.
- Pada `BRANCH_ACCOUNT_MODE=backend`, [konfigurasi notifikasi](../src/lib/server/orderNotifications/webPush.ts)
  mengembalikan `push_configured: false`. Pemasangan VAPID saja tidak mengaktifkan
  Web Push. Jangan menjanjikan notifikasi saat aplikasi tertutup. Alur pengiriman
  terdahulu dicatat di [ADR 0004](adr/0004-antrean-notifications.md).
- Arsip menolak periode yang masih memuat pesanan Masuk atau Diproses.

## 8a. Pemantauan dan pemeliharaan

Alarm kasir memproses proyeksi. [Alarm pemeliharaan](../src/lib/server/branchMaintenanceAlarm.ts)
terpisah memanggil pemroses audit per jam dan menilai retensi harian dengan batas
03.00 UTC. Mode backend melewati pengiriman push dan pemeriksaan alert HP pemilik
dari cron lama. Gunakan status koordinator, log, serta data monitoring yang tersedia
sesuai izin. Ketiadaan notifikasi tidak membuktikan layanan sehat.

Pembersihan `request_metrics` tetap menghapus metrik cabang yang lebih tua dari 90 hari,
FIFO menurut `rowid`, maksimal 5.000 per giliran. Pemilihan tetap memakai indeks waktu
per cabang; langkah `DELETE` mengambil `rowid` terpilih langsung agar tidak memindai
indeks cabang untuk kedua kalinya. Ini tidak mengubah pembacaan monitor/alert atau
menambah indeks. Seleksi tetap menafsirkan offset waktu dengan `julianday`.

## 8b. Pembaruan aplikasi PWA setelah deploy

- Banner **Versi baru siap dipakai** berarti worker baru sudah terpasang dan menunggu
  persetujuan. Selesaikan pesanan aktif, lalu tekan **Perbarui**. **Nanti** menunda pada tab itu.
- Klik mengirim `SKIP_WAITING`; halaman dimuat ulang satu kali setelah worker mengambil
  alih atau selesai berstatus `activated`. Tab yang belum dikontrol worker dapat menerima
  update tanpa event `controlling`; status aktivasi worker juga dipantau langsung.
- Aktivasi dari tab lain menampilkan **Aplikasi sudah diperbarui** dan tombol **Muat ulang**,
  tanpa memuat ulang tab kasir otomatis.
- Bila belum ada konfirmasi dalam 5 detik, banner tetap tersedia dengan pesan
  **Pembaruan belum selesai** dan tombol **Coba lagi**. Bila worker masih menunggu, klik mengulang permintaan aktivasi, bukan sekadar memuat ulang halaman. Pengguna tetap dapat bekerja atau
  menunda; aktivasi yang terlambat menunggu klik baru agar tidak memotong transaksi.
- Tab yang masih menjalankan kode updater lama perlu sekali muat ulang setelah rilis
  perbaikan. Jangan menghapus data situs untuk memperbarui: antrean offline dan identitas
  notifikasi tersimpan di perangkat.
- Bukti lokal: `pnpm test:pwa-updater` dan
  `node scripts/run-playwright-local.mjs e2e/pwa-updater.spec.ts e2e/offline.spec.ts`.
  Suite browser memakai worker fixture di loopback untuk menguji siklus dua tab,
  aktivasi tanpa controller, reload nyata, dan pemulihan timeout; bukan smoke produksi.

## 9. Pembersihan data uji

`scripts/wipe-branch-history.mjs` mengacu pada alur lama. Operasi remote lama
dinonaktifkan. Jangan menjalankan wipe terhadap D1 cabang aktif. Untuk pengujian,
gunakan fixture lokal atau lingkungan uji terisolasi dengan tujuan terverifikasi.
Simpan bukti data sebelum dan sesudah latihan serta periksa stok dan rekonsiliasi.
Lihat `pnpm test:d1-wipe` untuk pengujian skrip tanpa operasi wipe produksi.

## 10. Rotasi kredensial

`scripts/rotate-production-credentials.mjs` memakai `wrangler.pages.jsonc` lama.
Jangan menggunakannya untuk mengganti akun di tiga backend aktif. Gunakan pengaturan
keamanan cabang yang sesuai. Verifikasi hasil login, sesi perangkat lain, dan akses
kasir setelah perubahan. Jangan menyimpan atau membagikan rahasia di repo dan log.

Untuk rotasi kunci harga, data lama yang masih bertanda tangan harus tetap bisa
diverifikasi selama katalog atau antrean relevan masih berlaku. Tinjau
`POS_PRICE_SIGNING_KEY_PREVIOUS` dan `POS_PRICE_SIGNING_KEY_PREVIOUS_ID` pada
backend terkait. Periksa antrean HP dan proyeksi serta masa berlaku katalog sebelum
menonaktifkan verifikasi kunci lama.

## 11. Pesanan web (zatiarasjuice) di tab Masuk

Pesanan dari situs pesan menunggu di tab Masuk sebagai "menunggu cek QRIS". Belum menjadi penjualan.
Kasir mencocokkan nominal (harga menu + kode unik) dengan notifikasi QRIS, lalu menekan Terima
(kartu pindah ke Diproses) atau Tolak. Pada cabang kios terkoordinasi, Terima memerlukan shift
kios aktif dan katalog kios valid. Koordinator memakai harga dan stoknya sendiri, mencatat satu
penjualan per kode web, lalu menyinkronkannya ke D1. Nomor antrean dari koordinator langsung
sejalan dengan pelacakan web; kartu POS bisa tertunda hingga proyeksi D1 selesai.

Pesanan dari QR di lokasi bertanda **Di outlet**. Pelanggan membayar harga menu melalui QRIS
statis tanpa kode unik, lalu menunjukkan kode pesanan dan bukti bayar ke kasir. Tunggu pelanggan
hadir di depan kasir karena QR cetak bisa difoto dan dipindai dari luar outlet. Cocokkan kode
pesanan dengan kartu di tab Masuk, lalu cek bukti bayar dan riwayat QRIS outlet. Pastikan nominal
persis sama dan pembayaran tersebut belum dipakai untuk pesanan lain. Jika cocok, pilih **Cek QRIS
dan terima**, lalu konfirmasi. Jika bukti belum cocok atau uang belum masuk, tahan pesanan.

Pesanan grup muncul di tab Masuk dengan jadwal pengambilan WITA dan tombol **WhatsApp**. Kasir memilih
**Setujui pesanan** untuk membuka pembayaran QRIS pelanggan atau **Tolak permintaan**. Persetujuan
belum membuat penjualan POS. Jika QRIS belum tersedia setelah persetujuan, pilih **Coba lagi** pada
kartu tersebut. Setelah pembayaran, pesanan kembali ke tab Masuk untuk diterima seperti biasa.

- Konfigurasi backend POS cabang memakai `WEB_ORDERS_URL` (alamat HTTPS situs pesan) dan `WEB_ORDERS_TOKEN`
  (minimal 24 karakter, nilainya sama dengan `POS_API_TOKEN` di situs pesan). Polling pesanan hanya
  aktif bila keduanya valid; tanpa keduanya fitur mati dan Antrean kasir tidak berubah.
- Pemetaan cabang: samarinda = juanda, berau = merah-delima, balikpapan = kutilang.
- Pesanan di outlet dan pesanan grup memakai ID produk aktif di POS (`posProductId`). ID yang
  tidak ditemukan tidak diganti otomatis dengan produk bernama sama. Hanya item lama
  tanpa ID yang dicocokkan berdasarkan nama setelah penyeragaman spasi dan huruf.
  Nama yang tidak cocok atau ganda pada jalur ini membuat Terima ditolak.
- Jika harga web dan POS berbeda, penerimaan ditolak. Cocokkan riwayat dan bukti dana
  dengan pemilik sebelum mengambil keputusan. Penolakan tidak mengembalikan dana otomatis.
- Omzet tercatat sebesar harga menu. Kode unik (Rp1-99) tidak masuk POS.
- Tes: `pnpm test:web-orders` dan `pnpm test:shift-workerd`. Jalur QRIS manual untuk uji
  integrasi ini bukan pengganti verifikasi pembayaran server untuk checkout publik.

### Foto produk pada cabang kios terkoordinasi

Pastikan 0057 katalog dan 0058 foto sudah terpasang sesuai §3. Dengan 0058,
pembaruan langsung tanpa izin proyeksi hanya boleh mengubah `produk.gambar`.
Gunakan `NULL`, string kosong, atau URL proxy milik cabang produk, misalnya
`/api/upload?key=produk%2Fberau%2Fa00f-10.webp` untuk Berau. Kolom lain, termasuk
`updated_at`, harga, stok, dan status aktif, harus tetap sama. Penonaktifan produk
tetap melalui perintah katalog koordinator.

Untuk memasang foto katalog, verifikasi binding D1 per cabang dan bucket R2 tujuan. Gunakan daftar
ID produk yang sudah direview, unggah objek dengan key baru, lalu verifikasi hash hasil pembacaan
ulang sebelum mengubah satu pun referensi. Perbarui hanya referensi kosong dengan predikat cabang,
ID, dan nilai lama yang masih sama. Simpan nilai lama dan nilai baru untuk pemulihan bersyarat;
jangan menimpa foto yang sudah ada. Verifikasi ulang menu POS sesudah snapshot kios disegarkan.

Uji migrasi dan pemulihan di staging terisolasi sebelum produksi. Terapkan migrasi produksi lewat
jalur rilis yang terverifikasi setelah shift ditutup dan antrean proyeksi bersih. Jangan lepas
penanda alih jalur atau memakai izin proyeksi stok untuk impor foto.

### Menu publik untuk situs pesan

`GET /api/public/menu?outlet=<id>` memakai Bearer `WEB_ORDERS_TOKEN`. Respons sukses memakai `Cache-Control: no-store`
dan memuat `ok: true`, `outletId` dan `items` dengan `id`, `name`, `category`, `price`, `jumboPrice`,
`available`, serta `imageKey` bila valid. Menu hanya memuat produk aktif dengan harga
positif. Saat pengelolaan stok aktif, produk yang dilacak dengan saldo nol atau negatif
ditandai tidak tersedia. Saat pengelolaan stok dimatikan, saldo tidak membatasi menu.

Untuk uji katalog saja, isi `WEB_ORDERS_TOKEN` pada backend POS cabang yang diuji dan biarkan
`WEB_ORDERS_URL` kosong agar polling pesanan tetap nonaktif.
Di situs pesan, cocokkan `POS_MENU_URL` (alamat HTTPS POS) dan `POS_API_TOKEN` dengan
konfigurasi backend. Verifikasi outlet serta pembaruan cache pada situs yang diuji.
Saldo yang ditampilkan sebagai ketersediaan berasal dari D1. Kebijakan stok berasal
dari koordinator pada cabang terkoordinasi dan dari D1 pada cabang lain. Status menu
bisa tertinggal dari stok koordinator. Membuka menu tidak mencadangkan stok.
Uji ketiga pasangan cabang dan outlet secara terpisah di staging.
