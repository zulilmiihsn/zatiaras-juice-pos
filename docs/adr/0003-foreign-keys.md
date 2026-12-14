# ADR 0003 · Foreign key bertahap dan pemeriksaan integritas

Keputusan awal pada 23 September 2026 ditinjau kembali pada 9 Oktober 2026.
[Indeks keputusan](../README.md)

## Status skema

Repo sudah memuat [0045](../../drizzle/0045_transaksi_kasir_fk_buku_kas.sql) dan
[0046](../../drizzle/0046_bahan_mutasi_fk_bahan.sql) untuk dua relasi yang awalnya
ditunda. Keduanya memakai pasangan cabang dan ID untuk mencegah relasi lintas cabang.
Periksa `d1_migrations` dan skema tiap D1 untuk memastikan penerapan aktual. Gunakan
[runbook §3](../OPERATOR-RUNBOOK.md) untuk pemeriksaan dan penanganan kegagalan.

## Konteks saat keputusan awal

Relasi legacy (`transaksi_kasir.buku_kas_id`, `bahan_mutasi.bahan_id`) tanpa
foreign key mengandalkan service. Opsi: migrasi FK/unique/check bertahap.

## Keputusan awal sebelum 0045 dan 0046

Tunda penambahan constraint FK pada relasi legacy sampai preflight/approval migrasi tersedia. Alasan:

1. **Cloudflare D1 menegakkan FK yang dideklarasikan**, dengan `foreign_keys` aktif. Pernyataan sebelumnya bahwa D1 tidak menegakkan FK keliru. [Dokumentasi vendor](https://developers.cloudflare.com/d1/sql-api/foreign-keys/) dan regression workerd `scripts/restore-drill-local.test.mjs` membuktikan `PRAGMA foreign_keys = 1` serta penolakan insert dengan parent fixture yang hilang. Relasi legacy tanpa deklarasi FK tetap memerlukan detector/guard aplikasi.
2. Tanpa inspeksi data produksi aktual, constraint baru dapat menolak data
   legacy atau gagal di tengah shard (first-fail-stop) dan memblokir rilis.
3. Pertahankan constraint/guard yang sudah valid, tetapi jangan menganggapnya menutup seluruh integrity contract: audit independen masih menemukan gap restore dan expected-revision CAS ledger. Koreksi fakta bukan izin menjalankan migrasi FK production.

## Konsekuensi

- Sebelum migrasi enforcement apa pun, operator WAJIB menjalankan detector
  `src/lib/server/dataHealth.ts` (`findOrphanTransaksiKasir`,
  `findOrphanBahanMutasi`, `findNegativeStock`) terhadap backup produksi dan
  mencapai `clean: true` per cabang. Temuan diperbaiki manual — dilarang
  dedup/hapus otomatis.
  Perintahnya `pnpm d1:health` (`scripts/data-health.mjs`), dijelaskan di
  [runbook §3.1](../OPERATOR-RUNBOOK.md).
- Unique index yang sudah ada (idempotency, summary harian) dipertahankan.

## Perubahan yang menggantikan penundaan awal

**Fase 1 (migrasi 0045): `transaksi_kasir` → `buku_kas`.** FK komposit `(cabang_id, buku_kas_id)`
tanpa cascade. Kode aplikasi tidak perlu berubah: checkout, arsip, void, kulakan, dan rekonsiliasi
lulus seluruh tesnya dengan FK menyala, dan arsip serta void sudah menghapus anak sebelum induk.
Prosedur dan rollback ada di [runbook §3.2](../OPERATOR-RUNBOOK.md).

**Fase 2 (migrasi 0046): `bahan_mutasi` → `bahan`.** Kebijakan yang disepakati menolak
penghapusan bahan yang memiliki riwayat stok dengan 409; bahan yang dipakai resep juga tetap
terlindungi. FK komposit per cabang tanpa cascade melindungi riwayat, dan migrasi menggagalkan
preflight bila ada orphan, tanpa memperbaiki atau menghapusnya. Sebelum penerapan pada shard
mana pun, backup harus terverifikasi, `pnpm d1:health` harus bersih, dan uji D1/workerd serta
staging dan approval terpisah wajib selesai. Rollback memakai `scripts/rollback-0046-bahan-mutasi-fk.sql`
hanya dengan backup, write freeze, dan verifikasi paritas; catatan migrasi tidak dihapus otomatis.

- Constraint baru hanya diizinkan bila: didahului preflight hijau pada data
  produksi, forward-only, dan punya rollback/forward-fix guidance.
