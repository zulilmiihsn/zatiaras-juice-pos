# Panduan kasir dan pemilik

[Indeks](README.md) · [Alur transaksi](ARSITEKTUR.md) · [Runbook operator](OPERATOR-RUNBOOK.md)

**Jika pembayaran belum jelas, jangan menagih ulang.** Periksa dulu bukti pembayaran
dan status transaksi pada HP yang dipakai. Nomor pesanan dan struk resmi baru tersedia
setelah koordinator cabang menerima penjualan.

## Sebelum mulai bekerja

1. Saat internet tersedia, masuk dengan akun dan cabang yang benar. Pastikan lokasi
   sesuai dengan toko tempat kamu bekerja.
2. Di Beranda, periksa status toko. Jika toko sudah buka di HP lain, gunakan shift
   tersebut. Jika masih tutup, buka toko dengan modal awal dan PIN bila diminta.
3. Buka **Kasir** dan pastikan produk serta harganya sesuai. Tunggu sampai tampilan,
   katalog, dan status shift siap. Lakukan persiapan ini pada setiap HP.
4. Periksa pembayaran tertunda dari pemakaian sebelumnya. Jangan menghapus data situs
   atau memasang ulang aplikasi untuk menghilangkan peringatan.

## Menerima pembayaran

- **Tunai.** Periksa isi keranjang, porsi, tambahan, dan total. Masukkan uang diterima,
  periksa kembalian, lalu konfirmasi sekali.
- **Harga atau pilihan berubah.** Hapus item yang ditandai dari keranjang, lalu pilih
  ulang sebelum menerima pembayaran. Jika pelanggan sudah membayar, jangan tagih ulang.
  Untuk pesanan dari situs, ikuti pemeriksaan di Antrean, bukan membuat penjualan baru.
- **QRIS.** Cocokkan nama merchant dan jumlah dana yang benar-benar masuk di layanan
  pembayaran. Tekan **Sudah Diperiksa** hanya setelah dana terkonfirmasi. POS mencatat
  konfirmasi kasir. Jika tidak bisa memeriksa penerimaan, tunda konfirmasi.
- **Struk.** Tunggu nomor resmi sebelum menganggap penjualan sudah diterima cabang.
  Jika printer gagal, cari transaksi yang sama untuk cetak ulang. Periksa kertas
  sebelum mencetak lagi karena struk sebelumnya mungkin sudah tercetak sebagian.

## Mengubah identitas struk

Di **Pengaturan Printer**, kasir dapat mengubah nama toko, alamat, telepon, Instagram,
dan ucapan penutup untuk cabang tempatnya masuk. Perubahan yang berhasil dicatat dalam
log audit beserta akun kasir dan nama kolom yang diubah. Struk lama tetap menggunakan
identitas saat transaksi dicatat. Pengaturan keamanan dan pajak tetap khusus pemilik.

## Membaca status pembayaran

| Yang terlihat                                      | Yang perlu dilakukan                                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Memproses…**                                     | Tunggu hasilnya. Jangan membuka pembayaran kedua di tab lain.                                                        |
| **Tersimpan di HP, belum masuk laporan**           | Catatan masih lokal. Sambungkan HP yang sama, buka aplikasi dengan akun dan cabang semula, lalu tunggu sinkronisasi. |
| **Periksa pembayaran**                             | Respons belum pasti. Gunakan tombol ini untuk mengecek ulang pembayaran dengan ID yang sama.                         |
| **Perlu diperiksa**                                | Catatan ditahan. Cocokkan bukti pembayaran, shift, harga, stok, dan riwayat dengan pemilik.                          |
| **Simpan untuk diperiksa**                         | Setelah ruang simpan tersedia, simpan catatan untuk ditinjau. Tindakan ini tidak mengirim pembayaran.                |
| Struk resmi sudah ada tetapi laporan belum berubah | Periksa sinkronisasi cabang. Tunggu pembaruan D1 dan muat ulang laporan. Jangan input ulang.                         |

Jika penyimpanan gagal, jangan menganggap catatan aman sebelum aplikasi menyatakan
berhasil menyimpan. Pertahankan halaman dan catatan pembayaran, lalu minta bantuan pemilik.

## Ketika koneksi bermasalah

**Internet HP terputus.** Pada perangkat yang sudah siap, kasir dapat mencatat tunai
dan QRIS yang telah diperiksa. Shift harus sudah terbuka, sesi dan katalog belum
kedaluwarsa, dan penyimpanan HP berfungsi. Setiap HP memegang antreannya sendiri.
Buka dan tutup toko memerlukan koneksi. Status yang disimpan saat offline hanya terlihat di HP itu sampai terkirim.

**Internet ada, laporan tertinggal.** Koordinator dapat menerima pembayaran saat D1
terkendala jika layanan kasir dan izin masih valid. Pemilik dapat membuka
**Pengaturan → Kelola usaha → Status dan sinkron kasir → Periksa status**.
Status yang gagal dimuat berarti belum diketahui. Periksa juga setiap HP secara terpisah.

**Sinyal kembali.** Biarkan aplikasi aktif dengan akun dan cabang semula. Jika sempat
ditutup, buka kembali. Catatan yang gagal karena shift, harga, atau stok berubah
memerlukan pemeriksaan. Jangan mengubah jam perangkat atau memindahkan antrean ke akun lain.

**Pergantian hari.** Jika transaksi masih di HP saat lewat tengah malam, tanggal resmi
kios dapat berbeda dari waktu pelanggan membayar. Cocokkan tanggal WITA pada struk
resmi dan laporan. Penundaan dari koordinator ke D1 saja tidak menggeser tanggal struk.

## Meracik pesanan kasir

1. Buka **Kasir → Antrean** untuk langsung ke tab **Diproses**. Daftar memuat pesanan
   dari HP ini, koordinator, dan database pusat sesuai akses sesi. Pilih **Muat ulang
   Antrean** untuk memperbarui daftar.
2. Cocokkan nama, menu, porsi, tambahan dan catatan sebelum meracik. **Di HP ini** berarti
   pesanan belum mendapat konfirmasi koordinator. Saat internet putus, sepakati
   dengan kasir lain siapa yang meracik tiap pesanan. HP yang terputus tidak bisa
   saling memperbarui status.
3. Setelah pesanan siap, pilih **Selesai**. Jika pesanan atau statusnya belum tersinkron,
   biarkan aplikasi aktif saat sinyal kembali dengan akun dan cabang semula.
   Tunggu sampai pesanan tampil di D1 sebelum membuka kembali pesanan yang selesai.
   Jika pembayaran **Perlu diperiksa**, cocokkan dengan pemilik sebelum melanjutkan.

## Pesanan dari situs pelanggan

1. Di **Antrean → Masuk**, pilih pesanan outlet yang sesuai. Cocokkan total menu
   ditambah kode unik dengan dana QRIS yang masuk.
2. Pilih **Terima** setelah semua cocok. Kode unik tidak masuk omzet POS. Jika produk
   tidak ditemukan, stok habis, harga berbeda, atau pembayaran meragukan, catat kode
   pesanan dan minta pemilik memeriksa. Jangan ubah nominal atau tagih ulang pesanan
   yang sudah dibayar. Jangan mengganti produk berdasarkan kemiripan nama. Penolakan
   di POS tidak mengembalikan dana otomatis.
3. Pesanan yang diterima masuk **Diproses** setelah data tersinkron. Gunakan kode
   pesanan yang sama jika status situs terlambat. Tandai **Selesai** setelah pesanan
   selesai disiapkan. Periksa tab Masuk secara berkala saat bekerja.

## Masukan pelanggan

Masukan dari halaman Bantuan di website hanya dapat dibaca pemilik. Saat ada masukan baru,
pemberitahuan muncul selama POS terbuka di cabang tersebut. Jika POS sedang tertutup,
pemberitahuan muncul ketika pemilik membukanya lagi.

1. Buka **Pengaturan → Kelola usaha → Masukan Pelanggan**.
2. Pilih **Balas WhatsApp** jika pelanggan meninggalkan nomor.
3. Pilih **Selesai** setelah masukan ditindaklanjuti.

Masukan dihapus otomatis setelah 90 hari.

## Sebelum tutup toko

- Periksa semua HP, termasuk perangkat yang sempat offline atau berganti kasir.
  Pastikan tidak ada pembayaran yang belum pasti atau catatan kas yang masih di HP.
  Selesaikan item **Perlu diperiksa** bersama pemilik sebelum tutup toko.
- Cocokkan uang tunai, bukti QRIS, struk, dan penjualan shift. Minta pemilik meninjau
  selisih sebelum penutupan. Ringkasan offline menampilkan waktu pengambilan dan
  periode terakhir. Gunakan laporan online terbaru untuk mencocokkan hasil akhir.
- Tutup shift dari Beranda saat terhubung. Periksa status penutupan dan tunggu
  sinkronisasi cabang selesai sebelum arsip atau pekerjaan pemeliharaan.
- Jika masalah berlanjut, catat cabang, waktu WITA, HP yang dipakai, nomor pesanan
  bila ada, dan teks status. Jangan membagikan PIN, kata sandi, atau data pelanggan.
