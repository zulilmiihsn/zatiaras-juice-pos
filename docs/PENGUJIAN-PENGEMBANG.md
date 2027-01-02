# Pengujian pengembang ZatiarasPOS

[Panduan pengembang](../DEVELOPER-GUIDE.md) · [Runbook operator](OPERATOR-RUNBOOK.md)

## 5. Pengujian

| Perintah                              | Cakupan                                                         |
| ------------------------------------- | --------------------------------------------------------------- |
| `pnpm check` / `pnpm lint`            | Tipe, Prettier, ESLint                                          |
| `pnpm test:unit`                      | Seluruh `src/tests/*-tests.ts` paralel (SQLite in-memory)       |
| `pnpm test:coverage`                  | Coverage seluruh unit; gagal bila `src/lib/server` di bawah 82% |
| `pnpm test:coverage:critical`         | Gate coverage domain kritis dengan source loader TSX tunggal    |
| `pnpm exec tsx src/tests/<file> --d1` | Tes yang mendukung D1/workerd lokal                             |
| `pnpm test:operations`                | Skrip backup/restore/wipe/rilis                                 |
| `pnpm test:e2e:all`                   | Playwright, server dan D1 terisolasi per run                    |
| `pnpm test:release`                   | Rangkaian pengujian rilis lokal sesuai `package.json`           |

**Windows.** Sebagian tes di `scripts/staging.test.mjs` menjalankan Bash. Jika
tes validasi rilis gagal, periksa `where.exe bash` dan `bash --version`. Bila
Windows memilih Bash dari WSL yang belum aktif, buka Git Bash atau dahulukan
folder `bin` Git for Windows di PATH sesi terminal. Periksa kembali versi Bash.
Untuk menguji validasi cabang dan urutan migrasi secara terpisah, jalankan
perintah berikut dari direktori proyek.

```sh
node --test --test-name-pattern="^development |^single-branch production release|^production refresh requires the complete ordered migration ledger" scripts/staging.test.mjs
```

Untuk alur lintas akun, jalankan `pnpm test:branch-ingress` dan `pnpm test:web-orders`.
Setelah `pnpm build`, gunakan `pnpm test:branch-account-compiled` untuk gateway dan
tiga backend terisolasi. Gunakan `pnpm test:shift-workerd` dan `pnpm test:kiosk-browser`
untuk skenario beberapa perangkat. `pnpm test:offline` menguji kontrak lokal.
Skenario peluncuran PWA hasil build ada di
[compiled-offline-launch.spec.ts](../e2e/compiled-offline-launch.spec.ts).
Tes lokal tidak memastikan versi, kuota, atau keadaan transaksi produksi.

`test:unit` memakai test runner bawaan Node (`node --test`, paralel 4) atas semua
`src/tests/*-tests.ts`; `pnpm test:coverage` menambah laporan coverage `src/lib`.
Benchmark manual (`*.bench.ts`) tidak ikut.

`test:coverage:critical` memakai daftar eksplisit `CRITICAL_COVERAGE_TESTS` di
`scripts/test-coverage.mjs` dan batas per modul di `scripts/coverage-policy.mjs`.
Gate mencakup uang, fingerprint, replay stok, pajak, otoritas API, validasi ledger,
sesi, snapshot dan orkestrasi arsip. Laporan JSON menyimpan runtime, scope, serta
counter asli Node di `test-results/coverage/unit-coverage.json`. Modul wajib yang
tidak terukur, counter rusak, laporan lama, atau kegagalan child tidak dapat
mengesahkan gate. CI mengunggah laporan pada artefak `domain-coverage-<SHA>`.

Node dipin melalui `.node-version`. Pengukuran domain memakai satu loader source;
coverage native CLI dan SSR tidak digabung karena transformnya berbeda. Seluruh
tes CLI/SSR tetap wajib di unit/operations dan tidak dilewati. `test:coverage`
tetap diagnostik; persentasenya tidak mewakili cakupan E2E atau seluruh produk.

Coverage menghitung juga file yang tidak pernah di-load tes (0%), selama runtime Node
mendukung `--test-coverage-include-all`. Bila tidak, skrip memberi peringatan dan angkanya
hanya mencakup file yang dimuat. State klien juga memiliki tes unit seperti
`store-state-tests.ts`. Playwright memeriksa interaksi komponen dan browser.
Logika murni klien dapat diuji terpisah di `src/lib/utils`.

Menambah tes: buat `src/tests/<domain>-tests.ts` (otomatis ikut `test:unit`), daftarkan
`test:<domain>` di `package.json`, dan tambahkan langkahnya di `.github/workflows/ci.yml`.
`test:docs-drift` gagal bila salah satu terlewat. Tes harus deterministik: tanpa produksi, tanpa model
berbayar, waktu dibekukan bila relevan. Reproduksi bug dengan tes yang gagal dulu.

## 6. Jebakan umum

1. Jangan memanggil `realtimeManager.unsubscribeAll()` di komponen; pakai disposer dari
   `subscribe()`.
2. Jangan menghitung pajak dari laba kotor.
3. Jangan mempercayai waktu dari perangkat untuk keputusan uang tanpa batas.
4. Jangan menulis stok langsung lewat CRUD produk/bahan; pakai save-atomic, kulakan, atau
   rekonsiliasi.
5. Rollback aplikasi tidak mengembalikan schema D1.
