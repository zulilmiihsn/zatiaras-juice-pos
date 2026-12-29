# Runbook operator untuk restore dan migrasi D1

[Runbook operator](OPERATOR-RUNBOOK.md) · [Backup tiga D1 aktif](OPERATOR-RUNBOOK.md#1-backup-tiga-d1-aktif) · [Rilis dan pemeliharaan](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md)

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
> akun. Untuk pembaruan cabang yang sudah melayani transaksi, langsung ke [§4](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#4-deploy-aplikasi).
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
untuk memberi ruang. Setelah pindah akun, gunakan inventaris backup aktif di [§1](OPERATOR-RUNBOOK.md#1-backup-tiga-d1-aktif). Untuk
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
2. **Backup dan baseline:** jalankan [§1](OPERATOR-RUNBOOK.md#1-backup-tiga-d1-aktif) dan §2.1. Simpan manifest, hash baseline, dan SQL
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
  membuka pengecualian khusus untuk foto produk ([§11](OPERATOR-RUNBOOK-RILIS-DAN-PEMELIHARAAN.md#11-pesanan-web-zatiarasjuice-di-tab-masuk)).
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

1. Backup dan verifikasi ([§1](OPERATOR-RUNBOOK.md#1-backup-tiga-d1-aktif)).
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
produksi. Jalankan per shard terhadap file backup hasil [§1](OPERATOR-RUNBOOK.md#1-backup-tiga-d1-aktif):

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
