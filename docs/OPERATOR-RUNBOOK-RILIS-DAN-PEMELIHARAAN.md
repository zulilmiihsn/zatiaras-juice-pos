# Runbook operator untuk rilis dan pemeliharaan

[Runbook operator](OPERATOR-RUNBOOK.md) · [Restore dan migrasi D1](OPERATOR-RUNBOOK-D1.md)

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
   Mode deploy satu cabang hanya menerima Samarinda atau Berau. Migrasi skema Balikpapan terbatas pada 0057–0060 dalam prosedur [§3](OPERATOR-RUNBOOK-D1.md#3-migrasi-skema). Tetapkan `--branch`, `--active-inventory`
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

#### Koreksi penjualan offline yang ditolak

Buka **Koreksi Penjualan** sebagai pemilik di perangkat asal. Cocokkan struk, kasir, shift, item,
nominal dan metode pembayaran dengan bukti yang ada. Tuliskan alasan koreksi dan periksa nilai
pengganti sebelum konfirmasi. Pelanggan tidak ditagih lagi. Perubahan nominal perlu dicocokkan
dengan kas atau pembayaran QRIS yang benar-benar diterima.

- Koreksi hanya berlaku untuk penjualan yang ditolak koordinator di cabang yang sama saat shift
  asal masih aktif. Catatan kas manual (Catat) tetap memakai pemeriksaan jurnalnya sendiri.
- Bila transaksi lama belum memiliki bukti penolakan, kasir memakai **Cocokkan dengan pusat**.
  Hanya jika hasilnya belum tercatat, kasir dapat mengirim ulang isi dan ID yang sama. Jika pusat
  menerima yang asli, jangan membuat pengganti.
- Jika balasan terputus, periksa lagi dari perangkat asal. Jangan masukkan penjualan reguler baru.
  ID yang sudah tersimpan dengan isi lain atau perbedaan cabang dan shift tetap diblokir.
- Jurnal koordinator menyimpan data yang ditolak, kaitan ke pengganti, alasan, pemilik dan waktu.
  D1 menerima penjualan pengganti melalui proyeksi biasa. Verifikasi bukti sebelum tutup shift.
- Perbarui backend dan gateway terlebih dahulu, kemudian APK. Perangkat lama tidak memahami
  bukti pengganti. Pastikan antrean sudah kosong sebelum berpindah versi.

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
dan isi semula. Jika aplikasi mengonfirmasi penyimpanan lokal, ikuti [§0](OPERATOR-RUNBOOK.md#0-aturan-dasar). Jangan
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

Pastikan 0057 katalog dan 0058 foto sudah terpasang sesuai [§3](OPERATOR-RUNBOOK-D1.md#3-migrasi-skema). Dengan 0058,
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

Sebelum mengaktifkan checkout versi baru, rilis backend cabang dan gateway POS lebih dulu.
Mode `tracked` memerlukan koordinator stok aktif. Sebelum membuka QRIS, situs meminta
reservasi melalui `POST /api/public/web-orders/stock?outlet=<id>` dengan Bearer yang sama.
Gateway hanya meneruskan permintaan ke cabang outlet tersebut. Situs mengirim `items`,
`held` dan `heldIds` (maksimal 100 pesanan terbuka, paling lama dulu) serta
`reservation` berisi `orderId`, token unik per percobaan dan `expiresAt` dalam milidetik.
Balasan harus memuat `ok`, `outletId`, `available: true` dan `reservedOrderId` yang cocok.
Tanpa konfirmasi, pembayaran tidak dibuka. Saldo dan data pelanggan tidak dikirim.

Koordinator menahan produk, bahan dan tambahan sampai tenggat bayar 30 menit. Katalog kasir
menampilkan sisa yang bebas. Transaksi kasir diperiksa lagi saat dicatat. Penerimaan web
memotong saldo satu kali dan melepas reservasi dalam transaksi yang sama. Pembatalan harus
dikonfirmasi situs. Jika pembuatan pesanan dipastikan gagal, situs dapat mengirim `release`
dengan ID dan token asal. Jika hasilnya belum pasti, tunggu tenggat. Pesanan grup diperiksa
saat disetujui. Setelah tenggat, pesanan yang belum diterima harus lolos pemeriksaan ulang.
Kasir yang terputus dari pusat bisa memiliki saldo lama. Tunggu sinkronisasi sebelum mengandalkan
porsi terakhir dan periksa transaksi yang ditolak melalui Riwayat. Mode `ignored` tetap mengikuti
ketersediaan manual.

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
