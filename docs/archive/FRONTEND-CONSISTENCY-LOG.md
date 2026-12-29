# Log konsistensi frontend

[Pelacakan historis dan resep perbaikan](FRONTEND-CONSISTENCY.md)

## Log

- 21 Oktober 2026: F0 selesai. Skrip pengukur, tes ratchet, langkah CI, dan
  dokumen ini ditambahkan. Pemindaian awal mencatat 20 metrik.
- 21 Oktober 2026: F2 selesai. Menu `/pengaturan` jadi array + `{#each}`; tiga
  item `<a href>`, Install PWA tetap `<button>`, item terlarang `aria-disabled`.
  Kelas `.settings-menu-*` dibuang. `pureGotoButton` 5 → 2, `neutralNonSlate`
  279 → 276 (tiga `text-stone-400` duplikat hilang).
- 21 Oktober 2026: F3 selesai. `currentUserRole` di `catatState` dan
  `posPageState` jadi `$derived`. Di `login/+page.svelte` `selectedBranch.value`
  ditulis di handler `onchange` dan sekali lagi sebelum `loginWithUsername`
  (pilihan bawaan tanpa perubahan tetap harus masuk store). `effectAssignOnly`
  3 → 0.
- 21 Oktober 2026: F1 selesai. Blok `<style>` di `antrean/+page.svelte` dan
  `pengaturan/+page.svelte` dipindah ke tingkat atas berkas; compile keduanya
  kini menghasilkan CSS. `nestedStyle` 2 → 0.
- 21 Oktober 2026: F4 selesai. `+layout.svelte` dan `appNav.svelte` memakai
  `page` dan `navigating` dari `$app/state`. `appStoresImport` 3 → 0.
- 21 Oktober 2026: F5 selesai. Tombol `goto` di `monitoring` dan `pemilik/stok`
  jadi `<a href>` dengan `focus-visible:ring-2`; enam `HeaderBackButton` memakai
  `href` + `label` ("Kembali ke Pengaturan" / "Kembali ke Pengaturan Pemilik").
  Import `goto` yang tak terpakai dibuang. `pureGotoButton` 2 → 0,
  `headerBackGoto` 6 → 0.
- 21 Oktober 2026: F6 selesai. `console.log` di `layoutState` jadi
  `console.warn`. `__APP_VERSION__` didefinisikan di `vite.config.ts` dari
  `package.json` dan dideklarasikan di `app.d.ts`. Footer `pengaturan` dipindah
  ke dalam `<main>` (`mt-auto`) dengan versi dan tahun dinamis; tahun di
  `unauthorized` juga dinamis. `consoleLogClient` 1 → 0, `staleVersionText` 3 → 0.
- 21 Oktober 2026: F7 selesai. `min-h-[100dvh]` → `min-h-dvh` (18) dan
  `flex-shrink-0` → `shrink-0` (28) di 31 berkas `.svelte`; `h-[100dvh]` tidak
  ada. `calc(100dvh-…)` tidak disentuh. `arbitraryDvh` 18 → 0, `flexShrinkAlias`
  28 → 0. Efek samping: `duplicatedLongClassGroups` 36 → 35 (satu string
  kelas memendek di bawah 90 karakter setelah alias diganti).
- 21 Oktober 2026: F8 selesai. Sebelas berkas komponen di
  `src/lib/components/shared` di-rename PascalCase lewat `git mv` (dua langkah
  karena Windows tak peka huruf besar/kecil) dan 21 berkas yang mengimpornya
  diperbarui. Pencarian case-sensitive nama lama 0, `importPathCaseMismatch`
  tetap 0. `lowercaseComponentFiles` 11 → 0. Penjaga akhir: CI Linux.
- 21 Oktober 2026: F9a selesai. Tiga overlay `pos/bayar` (batal, peringatan QRIS,
  sukses) jadi `<AppModal align="bottom" zClass="z-alert" size="sm">`. Batal
  menutup lewat `closeModal` (Escape dan klik latar ikut menutup); QRIS dan sukses
  memakai `backdropClose={false}` tanpa `onClose` sehingga hanya tombol yang
  menutup, sama seperti sebelumnya. Keyframes `slideUpModal` dibuang; panel kini
  `max-w-md` (ukuran `sm` AppModal) menggantikan `max-w-sm`. `overlayFiles`
  17 → 14.
- 21 Oktober 2026: F9b selesai. Modal tambah pajak kustom jadi `AppModal`
  (`size="sm"`, `align="center"`, panel `max-w-md` menggantikan `max-w-sm`,
  animasi `animate-scaleUp` diganti transisi AppModal). Kartu status login
  (berhasil/gagal) berukuran sebesar isinya sehingga memakai `use:modalFocus`
  langsung di panel (`role="dialog"`, Escape menutup kartu gagal, kartu
  berhasil tidak bisa ditutup). `PinModal` dan `CropperDialog` memakai
  `use:modalFocus` di elemen `role="dialog"`; z-index numerik `z-40` di
  `PinModal` diganti token `z-modal`. Semantik tutup PIN tetap lewat handler
  window yang ada (Escape, tombol Tutup). `overlayFiles` 14 → 9.
- 21 Oktober 2026: F9c selesai. `TokoModal`, `NotifModal`, `DetailTransaksiModal`,
  `LaporanFilter`, dan dua pemilih tanggal di `laporan/+page.svelte` jadi
  `AppModal` (`align="center"`, `size="sm"`; panel `NotifModal` dan pemilih
  tanggal melebar dari `max-w-sm` ke `max-w-md`). `LaporanAISection` dan
  `AiChatModal` tetap berportal ke `body` dan memakai `use:modalFocus` di
  overlay (Escape lewat `onEscape`, handler keydown ganda dibuang; panel
  `AiChatModal` yang dobel `role="dialog"` jadi `role="presentation"`).
  Konfirmasi hapus lokal di `PendingTransactionsSheet` memakai `use:modalFocus`
  dan tetap membawa `data-testid`; Escape tidak menutup saat `removalBusy`.
  `overlayFiles` 9 → 0, `duplicatedLongClassGroups` 35 → 34 (efek samping).
- 21 Oktober 2026: F10 selesai. Snackbar `catat`, toast PWA terpasang dan
  notifikasi amber di `pengaturan`, serta toast galat `pos/bayar` kini memakai
  `<ToastNotification>` + `createToastManager()` yang dibuat di
  `catatState`/`pengaturanState`/`bayarState` dan diekspos sebagai
  `toastManager`; field boolean, pesan, dan timer buatan sendiri dibuang. Teks
  tidak berubah (snackbar tetap 1,8 dtk, PWA 4 dtk, lainnya 3 dtk); hijau
  jadi `success`, amber `warning`, galat `error`. Tampilan kini pil kecil
  seragam ala `ToastNotification`. `inlineToast` 3 → 0.
- 21 Oktober 2026: F11 selesai (e2e lokal tidak dijalankan karena memori rendah;
  CI jadi penjaga). Empat belas `role="button"` jadi `<button type="button">`
  dan `onkeydown` Enter/Space dibuang. Kartu yang membungkus tombol aksi dipisah
  area kliknya: pada `EkstraTab`, `KategoriTab`, `MenuTab` (daftar dan grid),
  `RiwayatTransactionCard`, dan `BahanTab` konten utama kini `<button>` dan tombol
  hapus/ubah stok menjadi saudaranya, bukan anaknya. `BahanTab` dan nominal di
  `RiwayatTransactionCard` punya tombol buka kedua dengan `tabindex="-1"` supaya
  seluruh kartu tetap bisa diklik tanpa tab stop ganda. Di `MenuFormModal`
  tombol hapus gambar dipindah jadi saudara tombol unggah (sebelumnya bersarang).
  Isi `<button>` di `LockedPagesCard` dan header toggle `MenuFormModal` dijadikan
  `span` (+ `block`) agar tak ada `div`/`p` di dalam tombol; toggle menu
  mendapat `aria-pressed`. `roleButton` 14 → 0.
- 21 Oktober 2026: F12 selesai. `src/app.css` mendapat `@layer components`
  berisi `.form-label`, `.form-label-eyebrow`, `.form-input`, `.form-input-soft`,
  dan `.form-input-pink` (dibuat dengan `@apply`, string utilitas persis sama).
  Diterapkan hanya pada string yang identik, sehingga tampilan sama secara
  konstruksi: empat FormModal + `MutasiBahanModal` (`form-label`, `form-input`,
  varian ikon `form-input pl-10 font-bold`), `LaporanFilter` + `laporan`
  (`form-input-soft`, `form-label-eyebrow`), `PosProductSheet`
  (`form-label-eyebrow mb-2`), `CredentialsCard` + `PinCard` + `printer`
  (`form-input-pink` + utilitas padding; `printer` menimpa border 1,5px, teks
  stone, durasi 200). Layer components membuat utilitas per-pemakaian tetap
  menang. Dibandingkan screenshot: tidak dilakukan (memori rendah), dijaga lewat
  konstruksi dan CI. Ceiling `duplicatedLongClassGroups` 36 → 26; grup sisanya
  berbeda tampilan (tombol, ikon, kartu) dan tak dimasukkan agar tak mengubah
  tampilan.
- 22 Oktober 2026: F13 selesai. `@theme` di `src/app.css` mendapat
  `--color-pink-500/600`, `--color-rose-500` (nilai sama dengan default
  Tailwind, jadi `pink-*` yang sudah ada tidak bergeser) dan `--color-canvas`.
  36 berkas `.svelte`: `from-/via-/to-[#…]` menjadi `pink-600/pink-500/rose-500`,
  `bg-[#faf7f8]` menjadi `bg-canvas`. Dua gradien di `app.css` memakai
  `var(--color-…)`. `pnpm build` memuat `.bg-canvas`, `.from-pink-600` dan
  `--color-canvas`. Screenshot sebelum/sesudah tidak dibuat (memori rendah);
  nilai warna identik secara konstruksi. `app.html` (`theme-color`) dibiarkan.
  Ceiling `brandHexClass` 118 → 0 dan `canvasHex` 23 → 0. Staging fase B+F12
  sudah dideploy (run `39644721351`, sha `7263dd1`).
- 22 Oktober 2026: F14 selesai. 276 kelas `gray|stone|zinc|neutral-<shade>`
  di 19 berkas `.svelte` menjadi `slate-<shade>` (shade dan modifier opasitas
  sama). Ini mengubah tampilan sedikit (slate sedikit kebiruan): pemilik perlu
  memeriksa di staging fase C. Ceiling `neutralNonSlate` 276 → 0. Gerbang
  statis hijau: `pnpm check`, eslint, prettier, `pnpm build`.
- 22 Oktober 2026: F15 selesai. `src/lib/utils/roles.ts` mendapat
  `isOwnerRole` (pemilik atau admin), `isKasirRole`, `isStaffRole` (kasir,
  pemilik, atau admin). 15 berkas UI dan store memakainya (8 halaman/layout, 7
  store). Perubahan perilaku sesuai keputusan pemilik: `admin` kini setara
  pemilik di menu Antrean (`pengaturan/+page.svelte`, `pengaturan/antrean`),
  `pengaturan/pemilik/riwayat` (akses halaman dan hapus transaksi),
  `securitySettingsState`, `bayarState` (peringatan sesi toko) dan
  `+layout.svelte` (notifikasi antrean). Server tidak diubah (F15b, Tertahan),
  jadi API tetap bisa menolak admin pada rute pemilik-saja. Kasus helper
  ditambah ke `src/tests/role-contract-tests.ts`. Gerbang: `pnpm check`,
  eslint, prettier, `pnpm test:frontend-consistency`, `pnpm test:unit` (170
  lulus). Ceiling `roleLiteralUI` 36 → 0. Literal peran di `src/lib/services/`
  (`autoApplyService`, `orderNotificationService`, `auth.ts`) di luar cakupan
  metrik dan tidak disentuh.
- 22 Oktober 2026: F16 selesai. Empat loop tidur-lalu-cek di
  `e2e/menu.spec.ts` (tab Kategori, Tambahan, Bahan, dan modal Tambah Menu)
  menjadi `expect(async () => { klik; expect(...).toBeVisible }).toPass({
timeout: 60_000, intervals: [500] })`. 14 `waitForTimeout` lainnya diberi
  komentar satu baris dan dibiarkan. Ceiling `e2eWaitForTimeout` 18 → 14. E2E
  lokal tidak dijalankan (memori rendah): verifikasi lewat CI.
- 22 Oktober 2026: F15b selesai, atas persetujuan eksplisit pemilik ("b":
  tiga rute di kartu ditambah rute antrean dan pemeriksaan domain stok).
  Memperluas akses `admin` di server menjadi setara `pemilik`:
  `api/pengaturan/stok` (GET/PUT, kini `requireAnyRole`; `can_manage_policy`
  memakai `isOwnerRole`), `offline-reviews` (GET dan PUT),
  `api/antrean` dan `api/antrean/status` (`requireAnyRole(['kasir','pemilik'])`),
  `orderNotifications/http.ts`, penerima notifikasi di
  `orderNotifications/repository.ts` (`isStaffRole`), serta pemeriksaan domain
  di `stockOfflineReview.ts` (setujui dan tarik), `stockReconciliation.ts`
  dan `stockReconciliationApi.ts` (`isOwnerRole`). Kartu menyebut `role !==
'pemilik'` di rute stok; kenyataannya `requireExactRole` lokal, dibuang.
  Tes yang mengunci "admin ditolak" disesuaikan: `stock-policy-tests` (GET
  admin 200, PUT admin lolos gerbang peran lalu 400 karena mode tidak valid),
  `stock-reconciliation-tests` (penolak non-pemilik jadi `kasir`),
  `antrean-tests` dan `antrean-notification-tests` (penolak jadi `tamu`; skenario
  "role berubah" memakai `tamu`). `pnpm test:unit` 170 lulus. Belum disentuh
  (di luar daftar yang disetujui): `requireOwnerPageSession` di `pageAuth.ts`
  (halaman arsip masih mengarahkan admin ke `/unauthorized`), batasan item
  kustom di `quoteUseCase.ts` dan `checkoutUseCase.ts`, serta literal peran di
  `src/lib/services/`.
- 22 Oktober 2026: kartu F17 (halaman arsip untuk admin, Tertahan), F18 (item
  custom untuk admin, Tertahan) dan F19 (literal peran di layanan klien, Todo)
  ditambahkan atas permintaan pemilik dari sisa F15b. Belum dikerjakan.
- 22 Oktober 2026: F17 selesai, atas persetujuan eksplisit pemilik ("tuntaskan
  semua F"). `requireOwnerPageSession` di `src/lib/server/pageAuth.ts` memakai
  `isOwnerRole`, jadi admin kini membuka `/pengaturan/pemilik/arsip` (API
  `/api/archive` sudah menerima admin lewat `requireAnyRole`, sehingga halaman
  adalah satu-satunya penghalang). `role-contract-tests` menyesuaikan: loader
  arsip untuk admin kini `{}`, kasir tetap diarahkan ke `/unauthorized`.
  Gerbang: `pnpm check`, eslint, prettier, `role-contract-tests`.
- 22 Oktober 2026: F18 selesai, atas persetujuan eksplisit pemilik (opsi 1:
  admin boleh membuat item custom). `buildPosQuote` (`quoteUseCase.ts`) dan
  `executeCheckout` (`checkoutUseCase.ts`) memakai `!isOwnerRole(session.role)`
  pada gerbang item tanpa `product_id`; pesan 403 tidak berubah. Admin kini bisa
  menetapkan harga bebas di transaksi, sama seperti pemilik. Kasus tes
  ditambahkan ke `antrean-tests` untuk jalur quote (kasir 403, admin dan
  pemilik lolos gerbang); jalur `executeCheckout` memakai gerbang yang sama
  tetapi tidak punya kasus tes sendiri karena butuh token quote bertanda
  tangan. `pnpm test:unit` 170 lulus.
- 22 Oktober 2026: F18 dirombak atas perintah pemilik ("kasir juga bisa kok
  input item custom"). Gerbang peran untuk item tanpa `product_id` dibuang dari
  `quoteUseCase.ts` dan `checkoutUseCase.ts`; kasir, admin, dan pemilik kini
  boleh membuat item custom. UI kasir memang tidak pernah menggerbangnya
  (`CustomItemModal`, komentar "Item kustom kasir" di `posCheckout.ts`), jadi
  server sebelumnya tidak selaras dengan UI. Harga tetap divalidasi server
  (`custom_price` harus lebih dari 0). Kasus tes `antrean-tests` diubah: tiga
  peran lolos. Muatan tes F18 sebelumnya memakai nama bidang salah (`nama`,
  `harga`) sehingga admin dan pemilik sebenarnya gagal 400 di tahap harga;
  gerbang peran saja yang diperiksa. Kini memakai `nama_kustom` dan
  `custom_price`. `autoApplyService.ts` (rekomendasi AI) tetap pemilik saja,
  tidak disentuh. `pnpm test:unit` 170 lulus.
- 22 Oktober 2026: F19 selesai. `orderNotificationService.ts`
  (`isStaffRole`, sejalan dengan server F15b), `auth.ts` (`isKasirRole`) dan
  `autoApplyService.ts` (`!isOwnerRole`, sejalan dengan F18) memakai helper
  peran. `RoleInput` di `src/lib/utils/roles.ts` dilebarkan ke `unknown`
  karena `role` di snapshot sesi offline bertipe `unknown`; helper hanya
  membandingkan dengan `===`, jadi nilai tak dikenal tetap `false`. Gerbang:
  `pnpm check`, eslint, prettier, `pnpm test:unit` (170 lulus). `autoApplyService`
  tidak punya tes unit sendiri.
- 22 Oktober 2026: F20 selesai, atas perintah pemilik ("perbaiki") setelah
  pemilik menemukan toast salah waktu di staging. Kartu ini baru, di luar
  rencana F0–F19. Dua halaman riwayat (umum dan kasir) tidak lagi menampilkan
  toast saat server menjawab `PIN_REQUIRED`, dan memuat ulang pada event
  `page-unlocked`. Tidak ada tes unit karena `riwayatService` belum punya
  berkas tes dan rantai impornya memuat store peramban; perilaku ini diuji
  manual di staging. Gerbang: `pnpm check` (0 galat), eslint, prettier,
  `pnpm test:frontend-consistency`.
- 22 Oktober 2026: F21 selesai, lanjutan F20 untuk halaman laporan. Helper
  `isPinRequiredError` dipindah ke `src/lib/utils/pinRequiredError.ts`
  (riwayat tetap mengekspor ulang agar pemanggil lama tidak berubah),
  `getReportData` meneruskan `PIN_REQUIRED`, dan `laporanState` tidak
  menampilkan toast saat layar PIN tampil serta memuat ulang pada
  `page-unlocked`. Gerbang: `pnpm check`, eslint, prettier, `pnpm test:unit`.
