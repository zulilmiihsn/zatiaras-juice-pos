# ADR 0001: Penyimpanan Nilai Uang Tetap REAL

Keputusan diterima pada 23 September 2026. [Indeks keputusan](../README.md)

## Penerapan pada kasir terkoordinasi

[Input pembayaran](../../src/lib/utils/kioskSaleInput.ts) dan
[jurnal kasir](../../src/lib/server/checkout/coordinatedSale.ts) memeriksa nominal
rupiah bulat dalam rentang aman. Proyeksi memeriksa ulang jumlah item, total,
dan nomor terhadap transaksi D1. Perubahan format nominal harus mempertimbangkan
data antrean HP, jurnal belum terproyeksi, snapshot struk, dan arsip.

Lihat [normalisasi uang](../../src/lib/utils/money.ts) dan
[perhitungan item](../../src/lib/server/checkout/financials.ts) untuk membedakan
pembulatan nilai jual dari presisi biaya.

## Konteks awal

Kolom uang (`buku_kas.nominal`, `transaksi_kasir.nominal/harga`, `produk.harga`,
agregat harian) bertipe `REAL`. Rupiah operasional berupa bilangan bulat,
sedangkan HPP (`biaya_per_satuan`, `nominal_hpp`) memakai pecahan hingga 4 desimal.
Opsi yang dipertimbangkan: migrasi massal ke integer minor-unit.

## Keputusan

Pertahankan `REAL`. Alasan:

1. Migrasi tipe massal pada ketiga D1 berisiko mengubah pembulatan, rentang nilai,
   histori, dan hasil laporan.
2. Disiplin pembulatan sudah ada di batas tulis: `normalizeMoney`/`roundMoney`
   untuk uang, presisi 4 desimal untuk HPP (`ingredientCost`).
3. Tidak ada bukti selisih sen pada regresi paritas arsip/laporan/POS.

## Konsekuensi

- Semua penulisan nominal baru wajib lewat normalisasi yang ada; dilarang
  aritmetika float mentah pada nominal rupiah di kode baru.
- Bila suatu hari ditemukan drift sen pada data nyata, buka ulang ADR ini dengan
  bukti row-level, backup, dan rehearsal migrasi per shard.
