# ADR 0008: Rilis aplikasi saat shift aktif

**Status:** Usulan; belum diaktifkan untuk produksi.

## Masalah

`refresh` produksi saat ini menggunakan prasyarat cutover: semua shift tutup
serta antrean koordinator kosong. Menghapus prasyarat saja tidak cukup. Pages
melayani aset ketiga Worker cabang, dan Worker dapat mulai merujuk aset rilis baru
sebelum aset itu tersedia di URL publik. HP yang memilih **Update nanti** juga masih
bisa memuat modul dari rilis sebelumnya setelah server berganti.

## Keputusan yang diusulkan

- Pertahankan jalur shift tertutup untuk perubahan skema, binding, otoritas shift,
  format penyimpanan dan perubahan kontrak yang tidak kompatibel. Jalur shift
  aktif hanya untuk pembaruan aplikasi yang terbukti kompatibel dua arah.
- Gunakan artefak CI terverifikasi untuk rilis kandidat **dan** rilis yang benar-benar
  sedang melayani. Cocokkan SHA Pages, versi Worker, skema, konfigurasi dan target
  masing-masing cabang sebelum mengirim apa pun. Simpan versi rollback Worker dan
  Pages, tanpa menjadikan restore D1 sebagai rollback kode.
- Publikasikan aset immutable kedua rilis sebelum mengalihkan Worker, tanpa
  mengganti HTML/gateway dan service worker lama pada fase persiapan. Aset dengan
  nama yang sama harus identik. Buktikan bahwa URL publik menyajikan file lama
  dan baru. Jangan kumpulkan HTML, worker, atau metadata mutable lama ke dalam
  paket rilis akhir.
- Alihkan Worker per cabang. Periksa fence D1, koordinator yang melayani dan
  kompatibilitas API pada setiap langkah. Status shift `open` sah; jangan membuka
  atau menutup shift dan jangan menghapus atau mengalihkan antrean. Jika satu
  cabang gagal, hentikan perpindahan dan verifikasi rollback kode.
- Setelah ketiga Worker terverifikasi, publikasikan Pages baru dengan aset kedua
  rilis. Pertahankan aset rilis lama selama perangkat di shift tersebut masih
  boleh menunda update. Jangan jalankan pembaruan berturut-turut saat shift aktif
  apabila paket tidak mencakup versi yang masih dipakai.

## Bukti sebelum aktivasi

Uji di staging dengan shift aktif dan setidaknya dua perangkat: satu tetap pada
rilis lama dengan pesanan belum dibayar dan satu memakai versi baru. Uji penjualan,
retry idempoten saat perpindahan, aset lintas versi, sinkronisasi, dan rollback
saat salah satu Worker atau aset gagal. Bandingkan ID shift, transaksi, struk dan
antrean. Uji negatif wajib menolak target, versi atau kontrak yang tidak cocok.

### Latihan lokal

Unduh artefak rilis sebelumnya dari run CI yang lulus dan ber-SHA cocok. Setelah
build kandidat, jalankan dari workspace kandidat dengan PowerShell:

```powershell
$env:ZPOS_ROLLING_PREVIOUS_ARTIFACT = '<folder artefak CI sebelumnya>'
$env:ZPOS_ROLLING_PREVIOUS_SHA = '<SHA lengkap artefak sebelumnya>'
rtk pnpm test:branch-account-compiled
```

Latihan ini memakai penyimpanan Workerd sementara, artefak SSR lama dan baru,
dan dua sesi HTTP. Ia menyiapkan aset dua versi sebelum mengganti Worker, menjual
pada kedua versi, dan memverifikasi retry struk serta rollback pada satu shift.
Ini tidak membuktikan propagasi Cloudflare atau perilaku tab/HP yang menunda
pembaruan. Uji browser dan deploy staging tetap diperlukan.

### Latihan staging

Workflow Deploy menerima `branch_route_drill=rolling:<ID run CI>` khusus target
`branch-account-staging`. ID tersebut menunjuk artefak yang masih aktif di Pages
staging. Workflow menolak SHA baseline yang tidak aktif dan perubahan checksum
konfigurasi atau manifest migrasi. Gateway staging menyajikan kedua versi aset
sebelum Worker cabang diganti; tahap ini tidak memigrasi D1, mengganti secret,
atau memperbarui relay penyimpanan. Jangan gabungkan input ini dengan mode
produksi, cutover, atau operasi lain.

### Pengaman versi Worker

Pada branch pengembangan, `refresh` Worker mengunggah semua kandidat tanpa
memindahkan trafik terlebih dahulu. Setiap cabang baru dialihkan setelah versi
aktif cocok dengan baseline. Jika pengalihan atau pemeriksaan gagal, rollback
berjalan terbalik dan hanya menyasar versi kandidat yang dibuat oleh rilis itu;
versi asing atau hasil yang belum pasti memerlukan pemeriksaan operator. Tes
failure injection mencakup kegagalan pemeriksaan, respons hilang sebelum atau
sesudah perpindahan, dan perubahan versi dari luar. Pengaman ini belum menyatukan
rollback Worker dan Pages dan tidak melonggarkan gate shift tertutup pada `refresh`.

`branch_route_drill=true` menjalankan latihan routing dan rollback di Cloudflare
pada Worker dan Pages sintetis sementara. Jika probe Worker kedua ditolak, dua
versi Worker sebelumnya harus terkonfirmasi, router tidak berubah, dan Pages
harus tetap menyajikan file kedua versi. Tes kemudian beralih ke shell Pages baru
lalu mengembalikan shell lama yang masih membawa kedua aset. Proyek dan Worker
sementara dibersihkan; tidak ada binding data toko dalam latihan ini.

Probe baca-saja tersedia di branch pengembangan, tetapi bukan izin deploy.
Versi produksi yang belum mendukung probe perlu transisi awal melalui jalur rilis
tertutup yang sudah terverifikasi. Tidak ada perubahan pada prosedur backup produksi.
