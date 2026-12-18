# ADR 0005 · Shift bersama dan transaksi beberapa perangkat

[Indeks keputusan](../README.md) · [Arsitektur](../ARSITEKTUR.md) · [Runbook](../OPERATOR-RUNBOOK.md)

## Keputusan yang diterapkan di kode

Cabang yang memakai kasir terkoordinasi mengarahkan perubahan shift dan penjualan
ke Durable Object `cashier:<cabang>`, baik saat D1 sehat maupun saat kuota terbatas.
Periksa konfigurasi backend serta `kiosk_shift_cutover` untuk menentukan status
masing-masing cabang. Perangkat lain tidak bertindak sebagai kasir utama.

- Kasir dan pemilik menggunakan `/pos` serta `/pos/bayar`. Kontrol shift tersedia di
  Beranda sesuai hak akses. Endpoint kios adalah `/api/pos/kiosk`. Rute prototipe
  `/operasional` telah dihapus.
- Login web yang berhasil dapat menyiapkan perangkat selama 48 jam. Sesi kasir
  berlaku hingga enam jam dan dibatasi masa izin perangkat. Saat kuota D1 habis,
  login cadangan memerlukan jaringan ke koordinator dan persiapan yang masih sah.
  Izin operasional tidak memberi akses umum ke Laporan atau Pengaturan.
- Tanpa jaringan, HP yang memenuhi syarat dapat menyimpan tunai dan QRIS yang telah
  diverifikasi manual. Nomor dan waktu resmi mengikuti penerimaan koordinator.
  Perubahan shift, stok, atau harga dapat membuat catatan lokal perlu diperiksa.
- Sinkronisasi D1 memakai jurnal berurutan dengan konfirmasi setelah batch.
  Proyeksi juga memproses kulakan, perubahan kebijakan stok, dan rekonsiliasi.
  Pesanan situs yang diterima memakai jurnal yang sama dengan ID `web:<kode>`.
- Pembatasan biaya pada rancangan awal tetap berlaku. Kapasitas layanan terbatas.
  Keberhasilan tes lokal tidak menjamin kesiapan setiap perangkat atau target produksi.

Kode acuan berada di [API kios](../../src/routes/api/pos/kiosk/+server.ts),
[jurnal](../../src/lib/server/checkout/coordinatedSale.ts),
[proyeksi](../../src/lib/server/kiosk/kioskD1Projection.ts), dan
[antrean HP](../../src/lib/services/kioskSaleOutbox.ts).

## Kontrak awal dan riwayat prototipe

> Catatan berikut merekam tahapan pengembangan termasuk pilot Balikpapan. Nama
> halaman, flag pilot, dan status aktivasi di bawah berlaku pada tahap masing-masing.
> Untuk pengoperasian sekarang gunakan [panduan kasir](../PANDUAN-KASIR.md) dan
> runbook. Batasan rancangan awal melarang aktivasi penagihan atau layanan berbayar.

Saat internet tersedia tetapi D1 menolak baca atau tulis, beberapa perangkat terdaftar di cabang yang sama harus tetap dapat login ulang setelah sesi kedaluwarsa, membuka toko, menjual, mencetak struk, berganti kasir, dan menutup toko. Satu akun kasir cabang boleh digunakan bersamaan pada beberapa HP kios terdaftar. Setiap HP memiliki sesi login sendiri: logout dari satu HP tidak mengeluarkan HP lain atau menutup shift cabang. Tidak ada tablet utama. Gangguan D1 bukan bukti bahwa toko tutup atau pengguna sah.

### Desain yang diusulkan saat itu

Gunakan satu koordinator persisten per cabang di luar D1 (misalnya Durable Object). Untuk menghindari dua sumber status, semua perangkat melewati koordinator yang sama untuk perubahan shift dan penerimaan transaksi, termasuk saat D1 sehat. Simpan perintah beserta hasilnya secara tahan lama sebelum menyatakan berhasil. Proyeksikan ke D1 secara idempoten; jangan hapus antrean sebelum commit D1 terkonfirmasi. Gangguan notifikasi tidak boleh membatalkan commit.

Siapkan identitas perangkat, kewenangan kasir terbatas waktu, dan snapshot harga bertanda tangan sebelum gangguan. Verifikasi identitas kasir saat login ulang tanpa membaca D1. Ikat sesi pada perangkat, cabang dan kasir; logout mengakhiri akses, bukan menghapus transaksi. Jangan gunakan snapshot localStorage sebagai bukti otorisasi server.

### Peralihan dan prototipe awal

Keputusan: hanya setelah toko tutup. Operator harus memeriksa setiap HP kios (termasuk yang logout) dan memastikan antrean kosong serta laporan sesuai struk. HP yang belum diperiksa bukan bukti antreannya kosong. Jangan melakukan peralihan bila ada selisih atau perangkat belum tersedia. Migrasi 0048 hanya memasang pengaman; tidak otomatis mengaktifkan cabang. D1 menolak jeda bila ada shift aktif, dan sebaliknya menolak pembukaan shift lewat jalur lama selama cabang dijeda. Jangan memasang penanda secara manual sebelum jalur baru dan pemulihannya siap dan diuji.

Halaman `/operasional` menampilkan status shift bersama. HP kedua dapat memuat ulang status tanpa membuka shift baru. Form buka toko hanya tersedia jika cabang sudah dialihkan, kios tutup, dan kebijakan izin tersedia. Tutup toko meminta konfirmasi untuk ID shift yang ditampilkan. Koordinator menyimpan penutupan sebelum mengosongkan shift aktif dalam transaksi yang sama. Permintaan ulang untuk shift lama tidak menutup shift baru. Penutupan ini belum memproyeksikan data ke D1 dan belum merekonsiliasi laci atau penjualan. Belum ada aktivasi cabang. Form pembayaran prototipe memakai katalog harga cabang yang disiapkan di koordinator; tanpa katalog valid, form tidak muncul. Setiap baris keranjang dapat memilih ukuran reguler atau jumbo (bila tersedia) dan tambahan yang diizinkan produk. Harga pilihan dan relasi produk–tambahan diverifikasi terhadap katalog sebelum commit. Pembayaran tetap tunai atau QRIS yang telah diperiksa kasir. Cetak browser memakai snapshot yang dikembalikan setelah commit, bukan perhitungan ulang dari katalog. Pemilik memuat ulang katalog bersama dari Pengaturan saat D1 masih tersedia. Katalog hanya berlaku untuk cabang asal sampai masa berlaku token habis; pengiriman snapshot lama tidak menimpa snapshot yang lebih baru. Memuat katalog tidak mengaktifkan cabang. Dua konteks Chromium lokal sudah menguji alur formulir. Smoke staging dan perangkat fisik masih menjadi syarat rilis.

### Jurnal penjualan koordinator pada fase pilot

Penerimaan transaksi dan penutupan memakai transaksi storage yang sama per cabang. Harga diverifikasi dari token katalog pada waktu server, bukan dari nominal perangkat. Jurnal menyimpan snapshot struk dan identitas shift sebelum mengakui transaksi. Kunci permintaan yang sama hanya mengembalikan hasil pertama; periode shift baru tidak menerima kiriman milik shift lama. Jurnal mencatat total tunai, total non-tunai, dan jumlah transaksi bersamaan dengan commit penjualan. Penutupan menyimpan salinan total tersebut; estimasi kas adalah modal awal ditambah penjualan tunai saja, belum termasuk mutasi kas manual. Jurnal mengalokasikan nomor per cabang dan tanggal WITA dalam commit yang sama. Proyektor memakai nomor yang sama di D1. Saat penanda alih jalur aktif, alokasi nomor jalur lama ditolak. Sesudah penanda alih jalur aktif dan shift lama tutup, operasi privat `/projection/prepare-numbering` mengambil nomor terbesar dari penghitung dan buku kas pada tanggal WITA yang sama. Koordinator melanjutkan dari nomor itu; percobaan ulang persiapan tidak mengatur ulang penghitung. Operasi privat ini juga menyalin stok awal produk dalam transaksi storage yang sama. Pada cabang dengan stok aktif, penjualan mencadangkan jumlah produk dalam transaksi yang sama dengan struk dan antrean; retry tidak mencadangkan ulang. Penyegaran katalog tidak menambah stok. Produk yang melacak resep dan tambahan berbahan memakai stok bahan bersama. Porsi dan konversi satuan mengikuti checkout pusat. Resep atau bahan yang tidak lengkap menolak penjualan tanpa mengurangi stok atau menerbitkan struk. Rekonsiliasi tetap prasyarat. Selama penanda alih jalur aktif, D1 menolak perubahan produk, bahan, tambahan, resep, dan kebijakan stok dari jalur lama. Hanya pembaruan kuantitas dari batch proyeksi yang boleh lewat; izin berada di dalam batch yang sama dan tidak bertahan setelah commit atau rollback. Operasi ini tidak memasang penanda alih jalur atau mengaktifkan kios. Perubahan shift dan penjualan masuk antrean proyeksi dalam urutan commit. Pemroses hanya boleh mengakui entri terdepan setelah commit D1 terkonfirmasi. Kegagalan mempertahankan entri dan urutannya. Proyektor terjadwal untuk cabang yang dikonfigurasi menyalin peristiwa ke D1 melalui jalur checkout dan melanjutkan dari entri yang belum dikonfirmasi. Migrasi `0049_kiosk_managed_shift.sql` membedakan shift proyeksi dari shift lama. Jangan mengonfigurasi cabang di `KIOSK_PROJECTION_BRANCHES` sebelum jalur penjualan, penjagaan penulis lama, dan uji penerimaan lengkap. Penjualan ini tidak boleh diaktifkan sebelum stok, penomoran bersama, dan sinkronisasi pusat terintegrasi.

### Riwayat pilot Balikpapan staging

Pada masing-masing HP uji, masuk dengan akun yang akan dipakai saat D1 sehat. Login yang sukses otomatis menyiapkan browser untuk mode cadangan selama 48 jam menggunakan hash yang telah diverifikasi; password asli tidak disimpan. Login sebelum perubahan ini tidak menyiapkan browser. Di cabang yang dikonfigurasi, perubahan username/password mencabut akses kios versi lama pada semua HP sebelum D1 menerima perubahan. Jika koordinator belum mengonfirmasi, perubahan kredensial tidak diterapkan. Jika D1 gagal sesudah pencabutan, ulangi perubahan saat D1 sehat; izin lama tidak dipulihkan otomatis. Pemilik Balikpapan staging memastikan shift lama tutup, antrean lokal kedua HP kosong, dan stok sudah dicocokkan. Lalu gunakan **Pengaturan → Mode cadangan kasir → Pengaturan mode cadangan → Aktifkan mode cadangan**. Realtime Worker staging menyiapkan dan menandatangani katalog pilot sendiri dengan `POS_PRICE_SIGNING_KEY` khusus Worker. Biarkan kunci Pages staging tetap utuh agar transaksi jalur lama yang masih antre tetap dapat diverifikasi. Snapshot harga kios berlaku 48 jam dan penyegaran terjadwal dimulai ketika sisa masa berlaku 36 jam. Saat D1 gagal, snapshot terakhir dipertahankan dan percobaan otomatis dibatasi sekali per jam; sinkronisasi antrean tetap dicoba terpisah. Katalog yang kedaluwarsa tetap tidak bisa dipakai. Jangan menyalin kunci produksi. Aktivasi memverifikasi katalog bertanda tangan, PIN dan stok sebelum memasang penanda; trigger menolak penanda bila ada shift aktif. Penanda dipasang sebelum membaca angka stok dan nomor final agar penulis lama tidak berlomba dengan pembacaan. Jika hasil tidak terkonfirmasi setelah penanda dipasang, jangan membuka shift atau melepas penanda; selesaikan persiapan yang sama dan periksa status terlebih dahulu.

Masuk dari dua HP terdaftar dengan cabang Balikpapan lewat `/login?kiosk=staging`. Ini menguji jalur sesi operasional dengan D1 tersedia tanpa menghabiskan kuota akun, bukan bukti kegagalan Cloudflare aktual. Flag pilot tidak ada di konfigurasi produksi.

### Riwayat pemulihan pilot satu akun

Rollback cabang bukan pengaturan harian dan tidak tersedia di UI. Jalur pemulihan darurat tetap memerlukan sesi pemilik cabang, CSRF, dan konfirmasi eksplisit lewat API. Rollback versi Pages saja tidak mengubah Worker, antrean koordinator, atau penanda D1. Jangan mengembalikan Pages ke versi yang tidak kompatibel dengan cabang aktif. Prosedur privat `/projection/rollback-staging` tetap menolak rollback jika shift masih aktif atau antrean proyeksi belum habis. Jika aman, koordinator dijeda secara atomik sebelum penanda pusat dilepas. Bila D1 tidak tersedia setelah jeda, ulangi rollback saat D1 pulih, jangan hapus penanda manual. Data penjualan dan struk tetap disimpan. Pilot yang sudah di-rollback tidak dapat diaktifkan ulang dengan snapshot stok lama. Prosedur ini diuji lewat API dengan sesi pemilik di Chromium, Workerd, dan D1 terisolasi. Tes memeriksa bahwa jalur pusat bisa membuka shift setelah penanda dilepas. Pilot staging yang aktif tidak di-rollback.

Kontrol pilot produksi hanya tersedia bagi pemilik cabang yang tercantum di `KIOSK_PRODUCTION_PILOT` pada Pages dan Worker. Daftar dipisahkan koma, misalnya `samarinda,balikpapan,berau`; Worker juga harus mencantumkan cabang yang sama di `KIOSK_PROJECTION_BRANCHES`. Konfigurasi ini tidak mengaktifkan cabang secara otomatis. Untuk membuka akses bagi ketiganya dalam satu jadwal, verifikasi shift tutup, antrean semua HP kosong, dan stok cocok untuk masing-masing cabang. Setiap pemilik mengonfirmasi aktivasi cabangnya sendiri. Flag staging dan produksi tidak boleh tumpang tindih untuk cabang yang sama. Worker perlu kunci harga sendiri; jangan putar kunci Pages saat ada transaksi lokal yang belum tersinkron. Flag produksi belum diaktifkan. Sebelum pilot, uji kontrol operator dan rute produksi untuk kasir terdaftar saat D1 sehat maupun ketika kuota habis. Jalur login uji `?kiosk=staging` bukan jalur produksi. Jangan memasang penanda produksi sebelum peralihan dan pencocokan data dari dua perangkat lulus di staging.

## Operasi setelah pilot

Koordinator tersedia untuk cabang dengan binding operasional yang sesuai. Penanda peralihan D1 tetap menentukan kapan kasir memakai koordinator. Sebelum menyiapkan cabang, pastikan shift lama tutup, antrean perangkat kosong, dan stok cocok. Pada **Pengaturan → Status dan Sinkron Kasir**, pemilik dapat memeriksa status atau menyiapkan cabang. Worker memperbarui katalog kasir secara otomatis setelah perubahan katalog berhasil diproyeksikan atau saat jadwal penyegaran tiba.

Katalog koordinator memuat kategori, foto, tipe, dan deskripsi produk. Kasir juga dapat menambahkan item melalui **Kustom**. Koordinator menyimpan nama dan harga item kustom di struk dan jurnal tanpa mencadangkan stok katalog untuk item tersebut.

## Bukti lokal dan skenario uji penerimaan

`pnpm test:shift-workerd` menjalankan dua sesi perangkat melalui endpoint privat koordinator dan D1 lokal yang sudah dimigrasi. Untuk kegagalan baca dan tulis yang disimulasikan, keduanya login, menjual, dan menutup shift. Proyektor tidak menghapus entri saat D1 menolak operasi. Setelah pulih, sinkronisasi diverifikasi dari jumlah transaksi, omzet, dan stok. Untuk skenario pemulihan D1, tes memakai operasi privat `/projection/initialize` yang memeriksa konfigurasi proyeksi, penanda alih jalur, nomor antrean, stok, dan katalog valid. Untuk cabang berkunci, koordinator menggunakan hash PIN yang sudah tersimpan dan meminta PIN saat buka atau tutup shift. Batas 20 percobaan per jam berlaku untuk seluruh perangkat cabang. PIN lama yang belum di-hash harus dimigrasikan sebelum peralihan. Penggantian PIN melalui jalur pusat ditolak selama penanda alih jalur aktif. Pengulangan tidak mereset shift. `pnpm test:kiosk-browser` menambah uji dua konteks Chromium terhadap hasil build SvelteKit: login, buka shift dengan PIN, jualan bersamaan, struk, tutup shift, dan pencocokan D1 setelah pulih. Proyeksi privat boleh memproses jurnal kios yang telah dikomit lebih dari tiga hari; token harga tetap diverifikasi pada waktu penjualan. Batas tiga hari untuk antrean browser tidak berubah. Binding kuota disimulasikan, bukan kuota akun Cloudflare aktual. Uji Workerd juga membuktikan 12 penjualan tertunda per cabang diproyeksikan tepat sekali dalam lima putaran pemrosesan sukses setelah D1 pulih. Ini bukan pengukuran kapasitas produksi; batas tiga peristiwa per putaran tetap berlaku.

- Tolak semua pembacaan D1 sejak sebelum login pagi; ulangi dengan semua penulisan ditolak. Dua perangkat yang sudah disiapkan harus berhasil login dengan akun kasir yang sama tanpa sesi lama. Ulangi saat baca dan tulis sama-sama ditolak. Setelah logout di HP pertama, pastikan HP kedua tetap bisa menjual pada shift yang sama.
- Dua permintaan buka toko serentak menghasilkan satu shift dan satu modal awal; nilai modal berbeda harus dilaporkan sebagai konflik, bukan ditimpa.
- Dua checkout paralel mendapat identitas dan nomor pesanan berbeda. Retry setelah respons hilang tidak membuat transaksi atau mutasi stok kedua.
- Tutup toko bersamaan dengan checkout menghasilkan urutan definitif. Logout/ganti kasir tidak mengubah pemilik transaksi yang menunggu sinkronisasi.
- Tolak kredensial salah, izin kedaluwarsa, dan akses lintas cabang. Setelah D1 pulih, cocokkan saldo laci, stok dan jumlah transaksi dengan struk yang diterima masing-masing perangkat.

Jika perangkat juga kehilangan jaringan ke koordinator, status global tidak dapat dijamin. Catatan lokal yang memang didukung harus diberi status lokal, bukan dianggap sudah diterima cabang. Peralihan sumber status membutuhkan rekonsiliasi shift aktif dan transaksi lama sebelum aktivasi produksi.
