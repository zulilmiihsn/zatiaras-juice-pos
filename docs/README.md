# Dokumentasi ZatiarasPOS

[Beranda proyek](../README.md) · [Kasir](PANDUAN-KASIR.md) · [Arsitektur](ARSITEKTUR.md) · [Pengembang](../DEVELOPER-GUIDE.md) · [Operator](OPERATOR-RUNBOOK.md)

## Pilih panduan sesuai pekerjaan

- **Kasir dan pemilik** dapat mengikuti [panduan shift dan pembayaran](PANDUAN-KASIR.md)
  saat koneksi putus, struk belum muncul, atau pesanan web belum masuk laporan.
- **Pengembang** dapat mulai dari [alur data](ARSITEKTUR.md) lalu membuka
  [peta kode, kontrak, dan pengujian](../DEVELOPER-GUIDE.md). Aturan perubahan oleh
  agen ada di [AGENTS.md](../AGENTS.md).
- **Operator** menggunakan [runbook](OPERATOR-RUNBOOK.md) untuk memilih lingkungan,
  memeriksa antrean, memverifikasi backup, dan menentukan prosedur rilis.

## Catatan keputusan arsitektur

Baca ringkasan status di awal setiap ADR sebelum menggunakan uraian lama.
Percobaan lokal, staging, dan rilis produksi memiliki bukti yang berbeda.

- [0001 · Penyimpanan uang](adr/0001-money-storage.md) menjelaskan pembulatan dan HPP.
- [0002 · Realtime dan audit](adr/0002-realtime-outbox.md) membedakan sinyal pembaruan dari catatan yang wajib tersimpan.
- [0003 · Foreign key](adr/0003-foreign-keys.md) mencatat penundaan awal dan perubahan skema 0045 serta 0046.
- [0004 · Notifikasi Antrean](adr/0004-antrean-notifications.md) membahas feed, suara, dan batas Web Push lintas akun.
- [0005 · Operasional beberapa HP](adr/0005-operasional-multi-perangkat.md) membahas koordinator shift dan jurnal penjualan.
- [0006 · Gateway dan akun cabang](adr/0006-satu-origin-akun-cabang.md) menjelaskan pemisahan backend dan penyimpanan bersama.
- [0007 · Identitas cabang](adr/0007-identitas-cabang-tanpa-duplikasi.md) menjelaskan kepemilikan baris selama pemulihan arsip.
- [0008 · Rilis saat shift aktif](adr/0008-rilis-saat-shift-aktif.md) mencatat syarat kompatibilitas dan pengembalian versi.

## Arsip

Dokumen berikut merekam keadaan saat penilaian dilakukan. Skor lama, hasil tes, daftar
pekerjaan, dan perintah di dalamnya tidak menetapkan status rilis sekarang.

- [Konsistensi frontend](archive/FRONTEND-CONSISTENCY.md)
- [Penilaian kualitas](archive/QUALITY-ASSESSMENT.md)
- [Rencana peningkatan kualitas](archive/QUALITY-ROADMAP-9-8.md)
- [Catatan pelaksanaan](archive/QUALITY-EXECUTION.md)
- [Tindak lanjut tinjauan](archive/REVIEW-REMEDIATION.md)

## Memeriksa pembaruan

Bandingkan perilaku dengan handler, kebijakan, migrasi, dan tes pada revisi yang sama.
Cocokkan perintah dengan [package.json](../package.json) dan pilihan rilis dengan
[workflow Deploy](../.github/workflows/deploy.yml). Untuk klaim mengenai produksi,
periksa versi yang aktif, bukti rilis, dan ledger target. Jalankan `pnpm test:docs-drift`
untuk memeriksa tautan relatif di README, panduan pengembang, AGENTS dan seluruh
Markdown dalam `docs/`. Pemeriksaan nama skrip pnpm melewati dokumen arsip.
Tes ini juga memeriksa workflow dan pendaftaran tes di CI. Perilaku aplikasi tetap
perlu diperiksa lewat tes yang sesuai dengan fitur.
