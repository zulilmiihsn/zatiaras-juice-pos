# ZatiarasPOS

Aplikasi kasir internal untuk Zatiaras di Samarinda, Balikpapan, dan Berau. Kasir dan
pemilik membuka satu alamat PWA. Gateway mengarahkan setiap sesi ke backend cabang
yang dipilih. Setiap cabang memiliki koordinator kasir dan database D1 sendiri.

**Sedang menjaga kasir?** Jika layar menampilkan **Tersimpan di HP, belum masuk laporan**,
biarkan data browser tetap utuh. Buka aplikasi di HP yang sama saat online dengan akun
dan cabang semula. Jika muncul **Periksa pembayaran**, ulangi permintaan yang sama.
Jangan membuat transaksi pengganti atau menagih pelanggan dua kali.

## Mulai dari sini

- [Panduan kasir dan pemilik](docs/PANDUAN-KASIR.md) menjelaskan persiapan shift,
  pembayaran, pesanan web, gangguan koneksi, dan pemeriksaan sebelum tutup toko.
- [Arsitektur](docs/ARSITEKTUR.md) menjelaskan pembagian data, waktu transaksi,
  antrean HP, dan cara jurnal cabang masuk ke D1.
- [Panduan pengembang](DEVELOPER-GUIDE.md) memetakan modul, kontrak API, dan pengujian.
- [Runbook operator](docs/OPERATOR-RUNBOOK.md) memuat backup, migrasi, rilis, dan pemulihan.
- [Indeks dokumentasi](docs/README.md) mencakup keputusan arsitektur dan arsip historis.
- [Panduan agen](AGENTS.md) memuat aturan perubahan dan verifikasi kode.

## Kapan transaksi dianggap tercatat?

Pada cabang dengan kasir terkoordinasi, ada tiga tahap yang bisa terlihat pada waktu berbeda.

1. **Tersimpan di HP.** IndexedDB menyimpan transaksi offline. Belum ada nomor resmi.
2. **Diterima cabang.** Koordinator mencatat transaksi, memperbarui total shift,
   mencadangkan stok bila dipantau, lalu mengembalikan nomor harian dan struk.
3. **Masuk laporan.** Proses sinkronisasi menulis buku kas, detail, mutasi stok yang
   berlaku, dan ringkasan ke D1 cabang. Laporan dapat tertinggal dari struk.

Jika internet tersedia tetapi D1 mencapai kuota, koordinator yang masih dapat dijangkau
bisa melayani kasir dengan izin, shift, dan katalog yang valid. Jika HP kehilangan
koneksi, tunai dan QRIS yang sudah diperiksa kasir dapat dicatat secara lokal setelah
persiapan online. Buka dan tutup shift memerlukan koneksi. Beranda dan Laporan hanya
dapat menampilkan ringkasan terakhir yang masih diizinkan.

## Cakupan aplikasi

- **Kasir dan shift** mendukung tunai, QRIS, porsi reguler atau jumbo, tambahan,
  gula, es, catatan, modal awal, serta cetak struk browser dan ESC/POS.
- **Antrean** menampilkan Masuk, Diproses, dan Selesai. Penjualan kasir dimulai
  sebagai Diproses. Pesanan situs pelanggan menunggu keputusan kasir di Masuk.
- **Katalog dan stok** mencakup produk, kategori, tambahan, bahan, resep, HPP,
  kulakan, dan rekonsiliasi. Kebijakan stok berlaku per cabang.
- **Keuangan** mencakup buku kas, riwayat, laporan WITA, pajak, PDF, dan arsip R2.
- **Akses dan bantuan** mencakup peran kasir, pemilik, dan admin, kunci PIN, serta
  asisten laporan dan pencatatan melalui OpenRouter.

## Teknologi dan lingkungan

Svelte 5, SvelteKit 2, TypeScript, Tailwind CSS 4, dan Vite 8 membentuk satu basis
kode. Cloudflare Pages melayani aset dan gateway produksi. Worker cabang menjalankan
API, Durable Objects mengoordinasikan kasir dan realtime, D1 menyimpan data relasional
melalui Drizzle dan SQL, dan relay bersama membatasi akses ke gambar dan arsip di R2.
Workbox mengelola cache tampilan. WebSocket memberi sinyal untuk memuat ulang data.
Web Push latar belakang dinonaktifkan pada backend lintas akun.

## Menjalankan aplikasi secara lokal

Gunakan Node.js sesuai [`.node-version`](.node-version) dan pnpm sesuai
[`packageManager`](package.json). Jalankan dari akar repo. Contoh memakai PowerShell.

```powershell
pnpm install
if (-not (Test-Path .env.local)) { Copy-Item .env.example .env.local }
```

Isi `POS_PRICE_SIGNING_KEY` di `.env.local` dengan kunci acak lokal minimal 32 karakter.
Gunakan kredensial uji saja. `OPENROUTER_API_KEY` diperlukan bila menguji asisten AI.
Jangan salin kunci produksi ke lingkungan pengembangan.

```powershell
pnpm d1:setup:local
pnpm dev
```

Setup menyiapkan D1 lokal Samarinda dan data UAT. Pilih Samarinda saat masuk dengan
akun fixture. Server pengembangan ini tidak mereplikasi pemisahan tiga akun. Untuk
menguji gateway, tiga backend lokal, dan koordinator, gunakan build dan pengujian berikut.

```powershell
pnpm build
pnpm test:branch-account-compiled
```

## Verifikasi dan rilis

- Dokumentasi diperiksa dengan `pnpm test:docs-drift` dan `pnpm exec prettier --check README.md DEVELOPER-GUIDE.md AGENTS.md docs`.
- Kualitas kode diperiksa dengan `pnpm check`, `pnpm lint`, dan `pnpm test:unit`.
- Jalankan `pnpm test:operations` untuk pengujian alat operasional dan `pnpm test:release`
  untuk rangkaian verifikasi rilis lokal. Lihat [daftar skrip](package.json) untuk cakupan tepatnya.

Rilis menggunakan artefak CI yang diverifikasi oleh workflow **Deploy**. Migrasi D1
merupakan operasi terpisah. Konfigurasi Wrangler lama dan beberapa perintah lama masih
ada untuk pengembangan atau kompatibilitas. Ikuti [runbook](docs/OPERATOR-RUNBOOK.md)
untuk menentukan sasaran. Keberadaan kode atau migrasi di repo tidak membuktikan versi
yang sedang berjalan di Cloudflare.
