# ADR 0002 · Realtime setelah commit dan antrean yang tahan gangguan

Keputusan diterima pada 23 September 2026. [Indeks keputusan](../README.md)

## Cakupan keputusan

Keputusan ini berlaku untuk sinyal muat ulang WebSocket setelah commit D1.
[Koordinator kios](0005-operasional-multi-perangkat.md) menyimpan penjualan
bersama entri proyeksi dalam transaksi yang sama. Entri proyeksi, intent audit,
dan event kedatangan Antrean mempunyai kebutuhan penyimpanan masing-masing.
Kegagalan sinyal hanya memengaruhi kesegaran tampilan. Jika status meragukan,
muat ulang data dan periksa urutan konfirmasi di [panduan kasir](../PANDUAN-KASIR.md).

## Konteks

`publishBranchEvent` dipanggil setelah commit D1. Bila layanan siaran tidak tersedia,
sinyal dapat hilang dan commit tetap sah. Opsi yang dipertimbangkan adalah menulis baris
event dalam batch yang sama dan menambah relay terpisah.

## Hasil spike

1. Konsumen realtime (badge stok, refresh katalog/laporan) sudah toleran loss:
   ada refetch dan `refreshBus`/retry client.
2. Outbox penuh butuh relay worker + dedup konsumen + retensi — biaya
   operasional nyata untuk insiden yang belum pernah teramati.
3. Kegagalan publish tidak pernah mengubah hasil commit (sudah diuji
   `pos-integrity` dan review `realtimePublisher`).

## Keputusan

Pertahankan best-effort. Adopsi outbox hanya bila salah satu terjadi dan
tercatat sebagai insiden: event hilang menyebabkan keputusan kasir salah,
atau DO downtime berulang. Saat itu, rancang relay + tabel outbox dengan
kontrak dedup per `(cabang_id, table, id)` sebelum implementasi.

## Audit bukan invalidasi realtime umum

Intent audit checkout ditulis ke `audit_log_outbox` dalam batch D1 yang sama dengan
transaksi, stok, dan event Antrean. Replay idempoten tidak membuat intent kedua.
Jika batch proyeksi gagal, D1 tidak mencatat sebagian penjualan. Penjualan yang
sudah diterima koordinator tetap berada di jurnal dan menunggu sinkronisasi.

Pada backend cabang, [alarm pemeliharaan](../../src/lib/server/branchMaintenanceAlarm.ts)
menjalankan pemroses audit tiap jam serta retensi harian dengan batas 03.00 UTC.
Cron tiap menit berasal dari konfigurasi satu akun terdahulu. Pemindahan ke tujuan
audit dan penghapusan sumber berjalan dalam satu batch. Entri rusak, terlalu besar,
atau terlalu tua masuk karantina.
Gangguan sink sesudah commit tidak menghapus intent dan tidak menuntut pembayaran ulang.
Default anggaran 40 statement SQL per tick; `AUDIT_MAINTENANCE_QUERY_BUDGET` (1–900)
hanya dinaikkan setelah volume disetujui.

Realtime checkout memakai execution context bila tersedia; tanpa itu publish ditunggu
hanya dalam batas waktu dan dibatalkan sesudahnya.

## Pengecualian spesifik: notifikasi kedatangan Antrean

[ADR 0004](0004-antrean-notifications.md) memisahkan feed kedatangan dengan cursor
dari invalidasi katalog, stok, dan laporan. Pengiriman Web Push latar belakang
dinonaktifkan dalam mode backend lintas akun. Kegagalan pemberitahuan sesudah
commit tidak membatalkan penjualan.
