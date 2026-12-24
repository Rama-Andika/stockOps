# StockOps — Aplikasi Penerimaan Barang Berbasis PO (Offline-First)

Implementasi dari `docs/prd.md` dan `docs/brd.md`.

Aplikasi web (PWA) untuk operator gudang memakai **PDT (Portable Data Terminal)** — perangkat apa pun yang
mendukung browser modern: mencatat barang
datang berdasarkan **Purchase Order (PO)** milik sistem admin yang sudah ada.
Seluruh fungsi inti berjalan **tanpa internet**; data disimpan di perangkat (IndexedDB),
lalu dikirim ke database pusat saat online.

- Template database: MySQL/MariaDB (diuji pada **MariaDB 10.4**, kompatibel dengan MySQL 5.x).
- Stack: React + Vite + Tailwind CSS + TanStack Start (Router + server functions) +
  Drizzle ORM + Zod + Dexie.
- Perilaku PWA: service worker manual (`public/sw.js`) + manifest.

## Dokumen

| Dokumen | Isi |
|---|---|
| [CLAUDE.md](CLAUDE.md) | Peta arsitektur, perintah, dan invariant lintas-fitur. Dibaca lebih dulu. |
| [docs/prd.md](docs/prd.md) | Kebutuhan fungsional (`FR-n.n`), non-fungsional (`NF-n`), aturan bisnis (§10), semantik tabel/kolom (§12), peta FR→berkas (§18). |
| [docs/brd.md](docs/brd.md) | Latar belakang dan proses bisnis. Tanpa ID kebutuhan. |
| [docs/deploy.md](docs/deploy.md) | Cara deploy ke server, langkah demi langkah. |
| [docs/pdt-keymap.md](docs/pdt-keymap.md) | Pemetaan tombol perangkat PDT. |

---

## 1. Cara Menjalankan (siap pakai)

Prasyarat: Node.js ≥ 20, MySQL/MariaDB berjalan di `localhost:3306`.

```bash
# 1) Konfigurasi (sudah tersedia .env default; salin dari .env.example bila perlu)
#    DB_HOST=127.0.0.1  DB_NAME=demo  DB_USER=root  DB_PASSWORD=root

# 2) Siapkan data demo (membuat 1 PO CHECKED, vendor, konversi satuan, user PDT)
npm run db:seed

# 3) Jalankan mode pengembangan
npm run dev            # http://localhost:3000 (--host; hanya http, TLS_* tidak berlaku. PDT di LAN: build + npm start dengan https, lihat bagian 6.1)
```

Login demo: **`pdt` / `pdt123`** (online pertama; setelah itu bisa login offline s/d 7 hari).

> **Catatan akses lokasi:** tiap user harus memiliki baris izin di `segment_user` (segmen `Lokasi`, `count = 1`) untuk lokasi yang boleh dikerjakan (`npm run db:seed` sudah membuatnya untuk user `pdt`). User tanpa baris akses tetap bisa login, tetapi daftar PO-nya kosong.

Barang untuk di-scan (barcode demo):
- `22001771` → SISIR ANAK SAILIYA — PO 10 KARTON (1 KARTON = 12 PCS)
- `22001773` → SISIR CARAVAN SET 4 — PO 5 PACK (1 PACK = 6 PCS)

Menjalankan seperti produksi (SPA build + server functions):

```bash
npm run build
npm start              # http://localhost:3000 (https bila TLS_CERT_FILE & TLS_KEY_FILE diisi)
```

> **Syarat produksi:** `npm start` menyetel `NODE_ENV=production` (hanya bila belum diset; `NODE_ENV` lain
> dari shell, mis. `development`, tidak ditimpa dan **mematikan** pengecekan di bawah). Dalam mode produksi
> aplikasi **menolak membuka koneksi database** bila `CREDENTIAL_HMAC_SECRET` masih nilai contoh/terlalu
> pendek (< 32 karakter) atau `DB_USER`/`DB_PASSWORD`/`DB_NAME` tidak terisi (di `.env` atau di shell).
>
> Penolakan ini baru terjadi pada permintaan database pertama (mis. login PDT), **bukan** saat `npm start`:
> server tetap menyala dan menampilkan "StockOps berjalan di ...", PDT hanya melihat "Server sedang
> bermasalah", sedangkan alasan lengkapnya (`Konfigurasi produksi tidak aman: ...`, pada baris log dengan scope `env`) tercetak di
> konsol server. Setelah mengubah `.env`, jalankan ulang `npm start` dari **folder root proyek** (di sanalah
> `.env` dibaca). Gunakan user database khusus (bukan `root`) dengan password tidak kosong.

Menghapus data demo: `npm run db:seed:clean`.

> **Catatan DB:** `.env` menunjuk database `demo`. Satu-satunya perubahan struktur pada tabel admin
> (BR-18) adalah tiga kolom dan dua indeks unik milik StockOps (bagian 3.4); selebihnya aplikasi
> hanya membaca dan menulis baris.
> Seluruh test otomatis memakai schema terpisah `stockops_test` dan **tidak menyentuh `demo`**.

---

## 2. Perintah Penting

| Perintah | Kegunaan |
| --- | --- |
| `npm run dev` | Jalankan aplikasi (dev server). |
| `npm run build` / `npm start` | Build produksi lalu jalankan server (static + `_serverFn`). |
| `npm run typecheck` | Pemeriksaan tipe (strict). |
| `npm test` | Seluruh test (unit + integrasi server + klien + komponen). |
| `npm run test:coverage` | Test + laporan cakupan. |
| `npm run db:test:setup` / `db:test:teardown` | Buat/hapus schema uji `stockops_test`. |
| `npm run db:seed` / `npm run db:seed:clean` | Pasang/hapus data demo pada DB `demo`. |
| `npm run db:columns` | Pasang kolom StockOps pada database di `.env`. `npm start` melakukannya sendiri; `npm run dev` tidak. |
| `npm run perf:probe` | Hanya DB pengembangan: isi riwayat tiruan lalu cetak waktu push dan unduhan; `-- --clean` menghapusnya (bagian 6.5). |

---

## 3. Arsitektur & Keputusan Penting

### 3.1 Alur data

```
PDT (PWA)                         Server (TanStack Start)            Database admin
──────────                        ───────────────────────            ──────────────
Dexie (IndexedDB)  ──pull──▶  server functions ──Drizzle/SQL──▶  pos_purchase (CHECKED)
  master & PO                   pullChunk (bertahap)                pos_purchase_item
  sesi DRAFT  ──push──▶  syncPush (transaksi) ─────────────▶  pos_receive   (DRAFT)
  outbox                       - buat receive_id & nomor           pos_receive_item
  kredensial                   - validasi over-receive agregat
                               - anti-duplikasi (idempoten) ◀──── balasan: ID & nomor resmi
```

Prinsip yang dijaga: **server adalah sumber kebenaran** (P-2), **idempoten** (P-3),
**tidak mengubah sistem admin** (P-4).

### 3.2 Aturan yang diimplementasikan

- **Hanya PO `CHECKED` pada lokasi yang diizinkan** yang ditarik & diproses (BR-1, BR-13). Server mengirim gabungan lokasi user ter-cache yang masih valid; perangkat menyaring daftar PO dan penerimaan per user yang sedang login. Sesi dari user tanpa akses lokasi PO ditolak sementara (`LOCATION_FORBIDDEN`) hingga akses dikembalikan.
- **PDT hanya membuat `DRAFT`** (BR-2).
- **Satu sesi = satu `pos_receive`** (BR-3); satu PO boleh banyak sesi/device (BR-4).
- **qty diinput dalam satuan PO**; `qty_purchase` disimpan = `conv_qty` vendor-item dan
  `conv_unit` = 1 (rasio konversi), default 1 dengan penanda bila konversi tidak ditemukan
  (BR-7, PRD 12.4).
- **Finansial dokumen dihitung ulang saat sinkronisasi** (PRD 12.11): `amount`,
  `discount_amount`, `total_amount` pada `pos_receive_item` dihitung dari data PO (diskon
  diprorata terhadap qty diterima); `total_amount`, `discount_total`, `total_tax` pada
  `pos_receive` dihitung ulang (pajak mengikuti `price_include_tax` PO); `type = 1`,
  `company_id` = NULL, `approval_1..3 = 0`, `pos_receive_item.status` = NULL. Pembulatan
  2 desimal (round half-up).
- **Riwayat dokumen & penolakan PO** (PRD 12.12): setiap dokumen yang berhasil dibuat menulis
  baris `document_history` (type 2, ref_id = receive_id). Bila server menolak sesi karena PO
  `CLOSED`/dihapus/validasi, sesi berstatus **Ditolak (REJECTED)** — tidak dihitung pada angka
  "Diterima", keluar dari antrian, bisa dihapus, dan daftar PO di-refresh otomatis.
- **ID & nomor dibuat server saat sinkronisasi** (BR-8, BR-17):
  `receive_id = (millis + 2^56 × appIdx) × 10 + digitAcak`, **appIdx PDT = 2**
  (admin = 1) sehingga tidak mungkin bertabrakan. Nomor `IN<MMYY><0001>` memakai
  `counter` per bulan.
- **Bigint selalu string/BigInt** (BR-12). Ini bukan teori: ID unit nyata
  (`504404793498968532`) lebih besar dari `2^53`, sehingga bila dikirim sebagai
  `number` akan kehilangan presisi.
- **Over-receive tidak ditolak** (BR-5): total lintas semua dokumen dihitung server,
  item yang melebihi ditandai dan menunggu persetujuan admin (F6).
- **Login offline maksimal 7 hari** (BR-10) + **pencabutan kredensial** saat password/login_id
  berubah di `sysuser`, berlaku untuk semua user ter-cache (BR-19), dideteksi server
  memakai fingerprint HMAC (password plaintext tidak pernah dikirim/di-cache).
- **Otorisasi perangkat:** pull, push, dan worklist over-receive wajib membawa fingerprint
  minimal satu user ter-cache yang **masih valid** (`assertAuthorizedDevice` di
  `src/server/services/auth-service.ts`). Tanpa itu, pull ditolak dan semua sesi push
  dibalas `UNAUTHORIZED` (sesi tetap di antrian device, tidak hilang). Sesi milik user yang
  kredensialnya baru dicabut tetap diterima selama perangkat masih terautentikasi.
- **Data dokumen dari PO:** `pos_receive.vendor_id`, `pos_receive.location_id` dan
  `pos_receive_item.company_id` diambil dari baris `pos_purchase`, bukan dari payload device
  (`pos_receive.company_id` tetap NULL).
- **Baris ganda dalam satu sesi** (item PO yang sama dua kali) dijumlahkan saat menilai over-receive;
  baris pengulangan hanya melaporkan kelebihan yang ditambahkannya sendiri, sehingga `excessTotal`
  sama dengan total akhir dikurangi jumlah dipesan.
- **Pemilik sesi (satu PDT dipakai bergantian):** setiap sesi menyimpan `userId` **dan** nama
  operator yang membuatnya (didenormalisasi saat sesi dibuat, jadi tetap tampil walau kredensial
  user sudah dicabut admin dan dihapus dari perangkat). Daftar Penerimaan memisahkan "Sesi saya"
  dari "Operator lain"; membuka sesi milik operator lain memunculkan konfirmasi lalu layar
  **baca-saja** — scan, ubah qty, undo, batalkan, dan finalisasi hanya untuk pemiliknya
  (`canEditSession` di `src/features/receiving/logic/session-owner.ts`). PO yang punya sesi berjalan milik operator
  lain **tetap** boleh diterima lewat sesi baru (dengan peringatan yang menyebut pemiliknya), dan
  **pengiriman tidak dibatasi**: tombol Kirim mendorong seluruh outbox termasuk dokumen operator
  lain, supaya dokumen final tidak tertahan menunggu pemiliknya login.
- **Dedupe sesi per PO:** sebelum membuat sesi, layar detail PO memeriksa apakah operator yang
  sedang login **sudah** punya sesi **berjalan** untuk PO itu (`findRunningSessionForPurchase` di
  `src/features/receiving/logic/session-owner.ts`). Bila ada, muncul lembar konfirmasi dengan dua pilihan:
  melanjutkan sesi itu, atau membuat dokumen baru. Tujuannya mencegah satu kiriman tercatat pada
  dua dokumen. Cakupannya sengaja sempit: **hanya sesi `RUNNING`** (dokumen yang sudah difinalisasi,
  sedang dikirim, atau gagal kirim adalah dokumen selesai — satu PO boleh diterima dalam beberapa
  pengiriman, BR-4) dan **hanya sesi milik sendiri** (sesi rekan untuk PO yang sama tetap boleh
  didampingi sesi baru, dengan peringatan yang menyebut pemiliknya). Membuat dokumen kedua **tetap
  diizinkan** tanpa syarat tambahan dan tanpa jejak khusus.
- **Pilih item dari daftar PO (jalan masuk tanpa scan):** barang tanpa barcode, berlabel rusak, atau
  curah bisa ditambahkan dengan memilih barisnya langsung dari daftar item PO, lalu mengisi qty.
  Pintu masuknya ada di slot kanan bilah scan selama kolom barcode kosong, dan di kartu hasil scan
  "Tidak dikenal"; bisa dimatikan per perangkat lewat Pengaturan (default menyala). Qty yang diisi
  **ditambahkan** ke qty yang sudah ada di sesi, sama seperti scan — satu PO item selalu satu baris
  (index `[sessionId+purchaseItemId]`). Konversi satuan, penilaian over-receive, dan bentuk baris
  yang dikirim ke server **identik** dengan jalur scan. Baris yang pernah menerima qty tanpa scan
  ditandai `pickedManually` di perangkat (sticky: artinya "sebagian qty baris ini tidak pernah
  diverifikasi barcode"), tampil sebagai penanda "Manual" di daftar item sesi dan di layar review,
  dan **tidak dikirim ke server** — `pos_receive_item.memo` tetap hanya memuat `PDT|OVER`. Penanda
  itu hanya turun kembali bila penambahan yang menyalakannya dibatalkan lewat tombol undo.
- **Keyboard layar di kolom scan (opsional):** Pengaturan → Cara Input Barang → **Sembunyikan Keyboard
  Layar saat Scan**. Mati secara default; disimpan per perangkat di `localStorage` (`stockops.preferences`,
  field `hideScanKeyboard`). Saat menyala, kolom barcode dan kolom qty di layar scan tidak memunculkan
  keyboard layar: scanner tetap mengisi kolom barcode, dan qty diisi lewat tombol **123** (atau tombol
  angka fisik PDT). Kolom lain — login, cari PO, cari item, nomor invoice/DO, serta kolom qty di editor
  baris dan pemilih item — tetap memunculkan keyboard, karena di sana mengetik adalah tujuannya. Saklar ini
  tidak mengubah pengaturan Android, jadi tetap bisa dipakai pada perangkat yang opsi keyboard layar
  Android-nya terkunci. Perubahan berlaku saat operator kembali membuka sesi penerimaan.

### 3.3 Keputusan untuk celah yang ada di PRD (didokumentasikan, bukan disembunyikan)

| Celah pada dokumen | Keputusan implementasi |
| --- | --- |
| Anti-duplikasi (idempotensi) | UUID sesi disimpan di kolom **`pdt_session_id`** (indeks unik) dan pada satu baris `document_history` yang ID-nya dihitung dari UUID itu, sehingga dokumen yang dihapus admin tidak dibuat ulang. Dokumen lama dikenali dari `note` (`PDT\|SESS=<uuid>;DEV=…;USR=…`, juga bila `;` dibuang ERP). Aman dikirim ulang (FR-5.3). |
| Penandaan over-receive | Kolom **`pos_receive_item.memo`** (varchar 120) dengan konvensi `PDT\|OVER;ORD=…;TOT=…;EXC=…` (FR-6.2). |
| Jam device salah | Tanggal penerimaan device disanitasi: bila di masa depan (>1 hari) atau terlalu lampau (>45 hari), dipakai waktu server (fungsi `sanitizeReceiveDate`). |
| Aturan pembatalan sesi final | Sesi yang belum difinalisasi boleh dibatalkan (hapus lokal). Sesi final belum tersinkron tidak dihapus otomatis. |
| Pencarian saat barcode rusak (B-4) | Selain `barcode`/`barcode_2`/`barcode_3`, pencarian juga mencocokkan kolom `code` barang. |
| Barcode ganda antar baris PO | Jika satu barang muncul di lebih dari satu baris PO, dicocokkan ke baris pertama yang ditemukan. |

### 3.4 Perubahan schema yang dibatasi

Server menambahkan sendiri saat menyala (`scripts/lib/pdt-columns.mjs`): `pos_receive.pdt_session_id`,
`pos_transfer.pdt_session_id`, `pos_transfer.pdt_doc_type`, dan satu indeks unik pada masing-masing
`pdt_session_id`. ERP menulis dengan daftar kolomnya sendiri, jadi kolom ini tidak dibaca maupun
ditimpa olehnya. Selama kolom belum ada, semua kiriman ditahan di perangkat
(`SCHEMA_NOT_READY`) dan tidak ada yang ditulis. Tidak ada perubahan lain: definisi tabel pada `src/server/db/schema.ts` **meniru DDL admin** (hanya kolom yang
dipakai; kolom lain mengikuti default database). Tidak ada migrasi/Drizzle Kit yang
dijalankan terhadap `demo`. Pembuatan schema uji menyalin DDL asli via `SHOW CREATE TABLE`
lalu melepas foreign key agar tidak bergantung tabel lain.

### 3.5 Virtualisasi daftar panjang

Enam daftar merender **hanya baris yang terlihat**: daftar PO, item PO di detail PO, pemilih item
(`ItemPicker`), baris sesi di kokpit, daftar dokumen di Penerimaan, dan log di Diagnostik. Batasnya
bukan tebakan — `pull` boleh mengambil 2000 baris, satu sesi boleh memuat 5000 baris, dan ring
buffer log memegang 2000 entri. Merender semuanya adalah *hang* di PDT kelas bawah, dan *hang*
terbaca operator sebagai aplikasi rusak.

Semuanya lewat satu komponen, `src/ui/virtual/virtual-list.tsx`:

- **Scroller ditemukan lewat context** (`src/ui/virtual/scroll-container.tsx`), bukan dengan
  menyusuri DOM. `<main>` milik shell adalah scroller untuk sebagian besar layar; kokpit dan
  `ItemPicker` menyediakan scroller sendiri.
- **Tinggi baris dihitung dari data**, tidak diukur (`src/ui/virtual/row-metrics.ts`), lalu
  dipaksa lewat inline style. Konsekuensinya: setiap baris teks di dalam baris virtual wajib punya
  `leading-*` eksplisit, dan teks yang bisa membungkus dipotong (`truncate`) atau diklamp
  (`line-clamp-2`). Nama barang dan nama vendor yang sangat panjang karena itu berakhir dengan
  elipsis atau maksimal dua baris.
- **Di bawah 60 baris, daftar dirender biasa** — jadi layar kecil tidak membayar biaya apa pun, dan
  perilakunya identik.
- **Posisi scroll daftar PO diingat** per kombinasi filter + kata kunci: kembali dari detail PO
  mempertahankan posisi, sedangkan menyaring atau mengetik melompat ke atas.

Yang **tidak** divirtualisasi: worklist over-receive (dibatasi server di 200 baris) dan layar
review.

### 3.6 Penerimaan dari dokumen transfer

Selain PO, operator menerima barang kiriman antar lokasi (`pos_transfer` berstatus `IN TRANSIT`).

- **Selesai sekaligus.** Berbeda dengan PO (yang hanya membuat dokumen `DRAFT`), penerimaan transfer
  langsung meng-`APPROVE` dokumen ERP dan memindahkan stok dari lokasi transit ke tujuan, dalam satu
  transaksi. Dokumen yang diterima dan tiap dokumen selisih dicatat di `document_history`.
- **Selisih menjadi dokumen baru.** Kurang: retur `IN TRANSIT` ke pengirim, diselesaikan admin di
  ERP (tidak tampil di PDT mana pun). Lebih: dokumen tambahan `APPROVED`. Qty dokumen asli tidak
  pernah diubah.
- **Perlindungan.** Dokumen diubah admin setelah dihitung → sesi kembali ke operator. Sudah diterima
  atau dibatalkan → ditolak. Stok transit tidak lengkap atau lokasi tanpa kode → ditahan sampai admin
  memperbaikinya.
- **Hak tulis database.** User aplikasi butuh `UPDATE` pada `pos_transfer` dan
  `pos_transfer_item`, serta `INSERT` pada `pos_transfer`, `pos_transfer_item`, dan `pos_stock`.

---

## 4. Struktur Proyek

```
src/
  core/                   Logika murni (dipakai server & klien, tanpa I/O, tanpa React)
    contracts/            Kontrak bersama (schemas, constants, diag-events)
    money/                Kalkulasi finansial pos_receive (pembulatan, prorata)
    receiving/            Logika penerimaan murni (memo, sanitize-date, uom)
    identity/             Skema ID admin (bigint), nomor dokumen IN<MMYY><NNNN>
    format.ts             Format mata uang, tanggal, desimal
  server/                 Backend & database admin
    env.ts                Konfigurasi lingkungan + pengecekan secret/kredensial produksi
    db/                   client (pool+Drizzle), schema, cache, rows, sql-utils
    crypto/               Fingerprint HMAC & verifikasi password legacy
    services/             auth-service, pull-service, sync-service
    functions/            Server functions (auth, data, sync)
  data/                   Akses IndexedDB / Dexie
    local-db.ts           Skema Dexie & migrasi lokal
    local-repo.ts         LocalRepository (satu-satunya akses ke IndexedDB)
    use-live.ts           Pembungkus useLiveQuery yang aman untuk SPA/prerender
  platform/               Browser adapters & module singletons
    theme.ts, toast.ts, feedback.ts, preferences.ts, scan-focus.ts, secure-context.ts, download.ts
  ui/                     Design system (bebas domain)
    primitives.tsx, feedback.tsx, layout.tsx, virtual/ (virtual-list, scroll-container, row-metrics)
  app/                    Bingkai aplikasi & composition root
    shell.tsx, top-bar.tsx, bottom-nav.tsx, app-bar.tsx, pwa.tsx, update-banner.tsx, theme-toggle.tsx
    store/                Store Zustand (slice auth, sync, app)
  features/               Vertical feature slices
    auth/                 Layar & form login, offline-auth (PBKDF2)
    purchase-orders/      Daftar & detail PO
    receiving/            Penerimaan barang (cockpit, session, review, over-receive, logic, hooks)
    sync/                 Sinkronisasi offline-first (engine, transport, sync-status)
    diagnostics/          Diagnostik, ring buffer log, ekspor CSV
    settings/             Pengaturan perangkat & preferensi
  routes/                 File-based routes tipis (createFileRoute + komponen fitur)
public/                   icon.svg + icon-*.png (PNG wajib untuk instal WebAPK di Android), manifest.webmanifest, sw.js, offline.html
scripts/                  seed demo, setup/teardown DB uji, server produksi
tests/                    unit, server, integration, component
```

---

## 5. Pengujian

`npm test` menjalankan 489 test pada 46 berkas:

| Lapisan | Berkas | Fokus |
| --- | --- | --- |
| Unit | `tests/unit/*` | ID bigint, nomor dokumen, UOM, barcode, over-receive (termasuk baris ganda), memo, angka desimal, kalkulasi finansial, validasi secret produksi, deteksi secure context |
| Server (integrasi MySQL uji) | `tests/server/auth-service`, `pull-service`, `sync-service` | login, pencabutan kredensial, **otorisasi perangkat**, pull bertahap, **idempotensi**, **over-receive lintas device**, penomoran, **rollback transaksi**, sanitasi tanggal, data dokumen dari PO |
| Klien (Dexie) | `tests/integration/local-repo`, `offline-auth`, `auth-webcrypto-guard`, `sync-slice-queue`, `sync-slice-refresh` | repositori lokal (transaksi baris sesi, `markSynced` idempoten, `markFailed` tidak menimpa SYNCED), progress PO, hash & kedaluwarsa kredensial, guard WebCrypto saat login, antrean eksklusif sync/unduh/refresh PO, penanda "PO perlu diperbarui" |
| Klien ↔ server ↔ MySQL | `tests/integration/sync-engine` | alur offline lengkap: pull → scan → finalisasi → sinkron → nomor resmi; replay idempoten; pencabutan kredensial; unduhan gagal atau timeout tidak menghapus data lama; hasil sinkronisasi diproses per sesi; refresh PO tidak menghapus sesi |
| Komponen UI | `tests/component/*` | komponen dasar, kontrol scan, form login, peringatan http di layar login (jsdom + Testing Library) |

> Jumlah test di atas dihitung manual dari `npm test`; perbarui bila menambah/menghapus test.

Contoh perilaku yang diuji secara eksplisit:

- Mengirim ulang sesi yang sama **tidak** menghasilkan dokumen ganda (Skenario C).
- Dua device menerima 6 dan 5 dari 10 → item ditandai over-receive sebesar 1, dokumen tetap `DRAFT`, muncul di worklist (Skenario B).
- Bila satu item gagal disimpan, **seluruh** dokumen dibatalkan (FR-5.7).
- `conv_qty` 12 → `qty_purchase` = 12 dan `conv_unit` = 1 (BR-7).
- `amount` 100000 & diskon item 39403.99 (dipesan 10) → terima 6 → `total_amount` 576357.61 dan `total_tax` 63399.34 (PRD 12.11).
- ID yang dibuat berada di namespace appIdx 2 dan **tidak pernah** masuk rentang appIdx 1 (BR-17).

---

## 6. PWA & Offline

- `public/sw.js` menyimpan shell SPA + aset statis; navigasi network-first dengan
  fallback shell. Panggilan `/_serverFn/*` dan `/api/*` selalu **network-only**.
- Service worker didaftarkan di **semua** environment (`registerServiceWorker()` di
  `src/app/shell.tsx`). Perilaku offline penuh hanya terjamin pada build
  (`npm run build && npm start`); di `npm run dev` cache shell bisa basi.
- **Naikkan `CACHE_VERSION` di `public/sw.js` pada setiap rilis yang mengubah aset** lalu jalankan
  `npm run build` ulang: daftar aset (`precache-manifest.json`) hanya dibaca saat service worker
  di-`install`, dan itu hanya terjadi bila isi `sw.js` berubah. Cache versi lama dibuang otomatis
  saat versi baru aktif. PDT cukup membuka aplikasi sekali saat online, lalu memuat ulang satu kali.
- Data kerja selalu tersimpan di IndexedDB, sehingga tetap bisa dipakai walau PWA
  belum terpasang.

### 6.1 HTTPS untuk PDT (wajib di jaringan LAN)

Browser hanya menyediakan service worker dan `crypto.subtle` (dipakai untuk kredensial
offline) pada **https://** atau **localhost**. PDT yang membuka `http://<IP-komputer>`
tidak bisa login maupun bekerja offline; layar login menampilkan peringatan.

**Aturan konfigurasi**

- HTTPS hanya tersedia lewat `npm start` (bukan `npm run dev`).
- `TLS_CERT_FILE` dan `TLS_KEY_FILE` harus diisi **bersamaan**. `scripts/serve.mjs` memuat berkas env
  (`.env.<mode>.local`, `.env.<mode>`, `.env.local`, `.env`, `stockops.env`) lebih dulu, baru membaca `TLS_*` dan
  `PORT`, jadi keduanya boleh ditulis di berkas env maupun di environment shell. Nilai yang sudah diset di shell
  menang atas berkas env, dan `DB_*` serta `CREDENTIAL_HMAC_SECRET` mengikuti aturan yang sama (dibaca dari folder
  tempat `npm start` dijalankan).
- Bila hanya salah satu variabel `TLS_*` yang diisi, atau file tidak terbaca (path salah, tanpa hak akses,
  atau private key memakai passphrase), server **berhenti** dengan pesan `[serve] ...` di konsol dan **tidak**
  jatuh ke http. Perbaiki path/isi variabel lalu jalankan ulang.
- Kunci privat (`key.pem`), `cert.pem`, dan `rootCA-key.pem` bersifat **rahasia**: jangan di-commit atau
  dibagikan, dan simpan di folder yang hanya bisa dibaca akun yang menjalankan server.

**Contoh memakai [mkcert](https://github.com/FiloSottile/mkcert) di komputer server (Windows)**

Pasang mkcert, lalu **buka jendela PowerShell baru** agar perintah `mkcert` dikenali:

```powershell
winget install FiloSottile.mkcert
```

Pasang CA lokal di komputer server:

```powershell
mkcert -install
```

Buat folder sertifikat:

```powershell
New-Item -ItemType Directory -Force C:\stockops-cert
```

Buat sertifikat (ganti `192.168.1.10` dengan IP komputer server, sebaiknya IP statis):

```powershell
mkcert -cert-file C:\stockops-cert\cert.pem -key-file C:\stockops-cert\key.pem 192.168.1.10 localhost
```

Jalankan server (variabel `$env:` hanya berlaku di jendela PowerShell yang sama; bila server dijalankan
lewat Task Scheduler atau layanan Windows, set variabelnya di sana):

```powershell
$env:TLS_CERT_FILE='C:\stockops-cert\cert.pem'; $env:TLS_KEY_FILE='C:\stockops-cert\key.pem'; npm start
```

Izinkan port 3000 di Windows Firewall (profil jaringan Private), kalau tidak PDT tidak bisa terhubung.

Di setiap PDT, pasang sertifikat CA mkcert sebagai sertifikat tepercaya: salin **hanya** file
`rootCA.pem` dari folder yang ditampilkan `mkcert -CAROOT` (jangan salin `rootCA-key.pem`) ke perangkat, lalu
pasang lewat Pengaturan → Keamanan → Enkripsi & kredensial → Instal sertifikat → Sertifikat CA (nama
menu berbeda antar versi Android, dan Android umumnya meminta kunci layar PIN/pola lebih dulu).
Setelah itu buka `https://192.168.1.10:3000` di Chrome dan pastikan halaman terbuka tanpa peringatan sertifikat.

**Perawatan:** sertifikat mkcert punya masa berlaku (tanggal kedaluwarsanya ditampilkan mkcert saat
membuatnya). Buat ulang sertifikat dengan perintah yang sama bila mendekati kedaluwarsa atau IP server
berganti, lalu jalankan ulang `npm start`; sertifikat hanya dibaca saat server dijalankan.

### 6.2 Mengganti secret & merilis versi baru

- **Mengganti `CREDENTIAL_HMAC_SECRET`** membuat semua fingerprint kredensial di semua PDT tidak cocok lagi:
  semua operator ter-logout, login offline hilang, dan pull/push ditolak sampai **satu user login online
  ulang** di perangkat itu. Sesi penerimaan yang belum terkirim **tetap aman** di antrian perangkat dan
  terkirim setelah login ulang. Beri tahu operator sebelum mengganti secret.
- **Setelah rilis baru:** buka aplikasi di PDT sekali saat online agar service worker memuat versi baru, lalu
  muat ulang satu kali. Perangkat yang masih menjalankan versi lama (sebelum otorisasi perangkat) akan
  ditolak saat pull/push sampai halaman dimuat ulang.

### Tema terang & gelap

Pengaturan → Tampilan & Umpan Balik → **Tema Terang**, atau ikon matahari/bulan di bagian atas
layar. **Tema gelap adalah default**, dan perangkat yang sudah terpasang tidak berubah saat
diperbarui. Pilihannya disimpan per perangkat di `localStorage` (`stockops.preferences`, field
`theme`) dan diterapkan sebagai atribut `data-theme="light"` pada elemen `<html>` — tema gelap
adalah **tidak adanya** atribut itu.

Warnanya hidup di ±49 token semantik di `src/styles/app.css`, jadi tema terang hanyalah satu blok
`:root[data-theme='light']` yang mendefinisikan ulang token-token itu; tidak ada komponen yang
disentuh. Atributnya dipasang dua kali: oleh skrip inline di `src/routes/__root.tsx` sebelum paint
pertama (tanpa itu setiap kali aplikasi dibuka akan berkedip gelap satu frame) dan oleh
`src/platform/theme.ts` untuk sisa sesi.

Mode **kontras tinggi** (`data-contrast="high"`) **sudah dihapus**: tema terang-lah mode untuk dok
bongkar yang terang, dan langkah warnanya dipilih supaya teks terkecil tetap lolos WCAG AA di atas
latar abu kertas. Konsekuensinya diterima sadar: **tidak ada lagi penguat kontras untuk tema
gelap** (shift malam memakai tema gelap polos).

`theme_color` di `public/manifest.webmanifest` tetap gelap, karena manifest dibaca sekali saat
install dan tidak bisa mengikuti sakelar runtime — jadi splash screen PWA selalu gelap. Meta
`theme-color` di dokumen **memang** mengikuti tema, sehingga status bar Android tetap sejalan.

### 6.3 Diagnostik & ekspor log

Pintu masuknya **Pengaturan → Info → Diagnostik & Log** (route `/diagnostics`). Layar itu untuk tim
IT, bukan untuk operator: ia menampilkan jumlah sesi per status, waktu kirim & unduh terakhir,
penanda daftar PO perlu disegarkan, dan daftar log terbaru yang bisa disaring jadi hanya `warn` dan
`error`.

Yang dicatat: kejadian **jaringan** (push per run, kegagalan per dokumen, unduh data, refresh PO)
dan kejadian **teknis** (error JavaScript yang tak tertangani, versi PWA baru siap). Yang **tidak**
dicatat, dengan sengaja: jejak login/kredensial, aksi operator (scan, qty, over-receive per scan),
dan **barcode** — sebuah berkas diagnostik beredar lewat aplikasi chat, dan `purchaseItemId` sudah
cukup untuk menelusuri baris yang bermasalah.

Beberapa keputusan yang penting dipahami sebelum mengubahnya:

- **Sukses per dokumen tidak dicatat.** Satu push membawa sampai 200 dokumen, jadi satu entri per
  dokumen yang berhasil akan mengisi seluruh ring buffer dengan baris yang tidak pernah dibaca dan
  menggusur kegagalan — satu-satunya alasan log ini ada. Yang dicatat: satu ringkasan per run
  (`PUSH_RUN`), ditambah satu entri untuk setiap dokumen yang **tidak** diterima, dan satu entri
  untuk dokumen yang diterima **dengan kelebihan terima**.
- **Urutan memakai `id`, bukan jam perangkat.** Jam PDT bisa salah; `id` (auto-increment) tidak.
- **Maksimal 2000 entri**, dipangkas berkala (tiap 100 penulisan, plus sekali di akhir tiap
  sinkronisasi). Log bertahan setelah logout — justru supaya masalah shift sebelumnya masih bisa
  ditanyakan — dan hanya hilang lewat tombol "Hapus Log".
- **Ekspor sepenuhnya lokal.** Berkas CSV dibuat di device; tidak ada data log yang dikirim ke
  server. Pemisahnya `;` dengan BOM UTF-8 supaya langsung terbuka benar di Excel berlokal
  Indonesia, dan isinya satu tabel berkolom `tipe` (`META` / `SESSION` / `LOG`) sehingga satu
  berkas membawa konteksnya sendiri.
- **Unduhan bisa ditelan WebView.** Sebagian WebView Android tanpa `DownloadListener` mengabaikan
  unduhan Blob tanpa pesan. Karena itu ekspor jatuh ke clipboard (ringkasan, bukan seluruh CSV —
  2000 baris tidak akan lolos sebagai satu pesan chat) dan mengatakannya kepada operator.

### 6.4 Log server & deploy dengan Docker

Log server ditulis oleh `createLogger` (`src/server/logging/logger.ts`, pino): satu objek JSON per
baris, ke **standard output selalu**, dan ke berkas harian `app.<tanggal>.<n>.log` bila
`LOG_TO_FILE=1`. Isi tiap baris: `level`, `time` (zona waktu proses, lengkap dengan offset),
`scope` (`auth`, `pull`, `sync`, `health`, `env`, `client`), `reqId`, dan field kejadian.
Error ditulis di field `err`: SQL tanpa nilai parameter, kode/errno MySQL, dan baris stack — teks
error asli tidak ikut, karena pesan error Drizzle mengulang semua nilai parameter.

| Variabel | Arti | Bawaan |
| --- | --- | --- |
| `LOG_LEVEL` | `trace`, `debug`, `info`, `warn`, `error` | `info` |
| `LOG_TO_FILE` | `1` = tulis juga ke berkas harian | mati |
| `LOG_DIR` | folder berkas log (relatif terhadap folder tempat server dijalankan) | `logs`; di Docker dipatok `/logs` |
| `LOG_RETENTION_DAYS` | berkas lebih lama dari ini dihapus oleh aplikasi | 30 |

**Mencari satu kejadian.** Setiap request ke server diberi id (mis. `20261125-101530-k7q2m`) yang
ada di header `X-Request-Id`, di setiap baris log request itu, dan — untuk kirim data — di
log diagnostik device (`detail.requestId`, ikut di ekspor CSV). Kegagalan server yang sampai ke
operator berakhir dengan `(Kode: KATEGORI#id)`; id itulah yang dicari:

```bash
docker compose -p <project> logs app | grep <id>
grep <id> logs/app.*.log
```

Kirim yang tidak pernah sampai ke server (offline, timeout) memang tidak punya id; log device
mencatatnya sebagai `PUSH_TRANSPORT_FAILED`.

**Docker.** `docker-compose.yml` ikut di setiap paket rilis (tanpa Dockerfile). Perintah, variabel,
rollback, dan cara pindah dari container buatan tangan ada di
[docs/deploy.md](docs/deploy.md). Folder `logs` di samping
`stockops.env` dibuat sekali (`mkdir <folder deploy>/logs`) sebelum `up` pertama.

**Tanpa Docker.** Jalankan `npm run serve:staging` atau `serve:production` di bawah pengelola proses
yang merotasi standard output. Contoh unit systemd (**belum diuji di server**; sesuaikan path dan
lokasi `node`):

```ini
[Unit]
Description=StockOps (staging)
After=network.target

[Service]
User=oxy
WorkingDirectory=/home/oxy/web-server/oxy-stockops-staging-5005/releases/<rilis>
EnvironmentFile=/home/oxy/web-server/oxy-stockops-staging-5005/stockops.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node scripts/serve.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Isi `stockops.env` memuat `APP_ENV=staging` (atau `production`) dan, bila ingin berkas log,
`LOG_TO_FILE=1` dengan `LOG_DIR` berupa path absolut yang bisa ditulis `User` di atas. Jangan
menjalankan server dengan `nohup node ... > out.log`: berkas itu tumbuh tanpa batas karena standard
output tidak dirotasi oleh aplikasi.

### 6.5 Beban sinkron, batas login, dan indeks

**Banyak PDT mengirim bersamaan.** Satu sesi penerimaan memegang 3 koneksi database selama berjalan (dua kunci bernama dan satu transaksi), dan pool berisi 15 koneksi. Karena itu sesi diproses paling banyak 3 sekaligus per proses; sesi lain mengantre, lebih lambat tetapi tidak gagal. Tanpa antrean, 8 push bersamaan memakan 20 detik dan separuhnya gagal, dan 12 push bersamaan gagal semua. Satu server MariaDB yang dipakai beberapa tenant harus punya `max_connections` di atas jumlah tenant x 15 (periksa dengan `SHOW VARIABLES LIKE 'max_connections'`). Baris log `push selesai` memuat `durationMs` (lama satu push) dan `waitedMs` (lama sesinya mengantre); ukuran satu push (sampai 200 sesi) baru diturunkan bila angka itu dari push nyata mendekati batas waktu nginx.

**Satu dokumen besar.** Penerimaan transfer menulis stok secara berkelompok (500 baris per perintah). Terukur 5000 baris dengan semua barang berselisih: sekitar 4,5 detik di MariaDB 10.4 dan 2 detik di MySQL 5.7, sebelumnya 29 dan 44 detik, di atas batas tunggu 30 detik perangkat.

**Riwayat yang besar.** Tabel `pos_receive` dan `pos_receive_item` menyimpan seluruh riwayat penerimaan perusahaan, dan dua kueri sinkron membacanya tanpa indeks. Aplikasi tetap benar tanpa indeks, hanya lebih lambat; dua indeks yang disiapkan di `scripts/sql/stockops-indexes.sql` mempercepatnya (jumlah sudah-diterima 4 detik menjadi 4 milidetik, nomor urut dokumen 0,4 detik menjadi 1 milidetik). Indeks dibuat **dengan tangan oleh owner atau DBA ERP, tidak pernah oleh aplikasi**: kirim dulu `stockops-indexes-check.sql` (hanya membaca; angka terakhirnya harus 0), jalankan `stockops-indexes.sql`, dan simpan `stockops-indexes-rollback.sql` untuk membatalkan. Yang perlu diminta ke DBA ada di [docs/deploy.md](docs/deploy.md).

**Batas percobaan login.** Percobaan login online yang gagal berulang untuk satu ID diperlambat: 3 kegagalan pertama tanpa jeda, lalu percobaan berikutnya harus menunggu 1, 2, 4 ... detik sampai maksimal 60 detik; selama menunggu, password yang benar pun ditolak. ID dihitung tanpa membedakan huruf besar-kecil, aksen, dan spasi di ujung. Hitungan ada di memori satu proses, bukan per alamat IP (proyek ini dipasang dengan dan tanpa Docker), jadi orang luar bisa membuat satu ID menunggu dengan sengaja salah tebak; merestart server menghapus semua hitungan.

**Mengukur.** `npm run perf:probe` (hanya database pengembangan; butuh `npm run db:seed` lebih dulu) mengisi ratusan ribu baris tiruan lalu mencetak lama push satu sesi, agregat unduhan, dan 12 push bersamaan, sebelum dan sesudah pengisian. `npm run perf:probe -- --clean` menghapus persis baris yang dibuatnya. Skrip menolak jalan bila `DB_HOST` bukan komputer ini, `DB_NAME` bukan `demo` (nama lain hanya boleh dengan mengisi `PERF_ALLOW_DB` dengan nama yang sama persis, karena terowongan SSH ke server asli pun tampak seperti komputer ini), atau `APP_ENV` berisi staging atau production.

## 7. Keterbatasan yang Disadari

- Target perangkat (varian GMS/non-GMS, versi Android) masih perlu dikonfirmasi.
- Toleransi over-receive untuk barang timbangan belum ada (sesuai keputusan fase ini).
- Pengesahan/persetujuan over-receive dilakukan di website admin (di luar aplikasi ini);
  aplikasi hanya menandai dan menyediakan `overReceiveWorklist` untuk verifikasi.
- Otorisasi bersifat per **perangkat**: `userId` di payload sesi belum dicocokkan dengan kredensial yang
  terautentikasi, jadi perangkat yang memegang satu kredensial valid secara teknis bisa mengirim sesi atas
  nama user lain (jejak `pos_receive.user_id`). Perlu keputusan produk bila dianggap risiko.
- **Penanda pemilik sesi adalah pencegah kekeliruan, bukan kontrol akses.** Seluruh aturannya
  berjalan di perangkat (`src/features/receiving/logic/session-owner.ts` + layar sesi); server tidak memeriksa pemilik
  sesi sama sekali, sehingga keterbatasan `userId` pada butir di atas tetap berlaku utuh.
- Sesi **berjalan** milik operator yang tidak kembali (mis. kredensialnya dicabut admin) tidak bisa
  dilanjutkan, diambil alih, atau dihapus oleh operator lain. Sesi itu menetap di perangkat, dan
  qty-nya tetap ikut dihitung pada progres PO lokal — PO-nya masih bisa diterima lewat sesi baru,
  dan layar detail PO menyebutkan asal angkanya. Fitur ambil-alih/purge belum dijadwalkan.
- **Dedupe sesi per PO hanya berlaku di satu perangkat dan hanya untuk sesi `RUNNING`.** Server
  tidak memeriksa apa pun saat `syncPush`, jadi dua PDT berbeda tetap bisa membuat dua dokumen untuk
  satu kiriman yang sama. Begitu pula satu PDT yang masih memegang dokumen `Gagal kirim` untuk PO
  itu: sesi baru tidak ditahan. Efek terburuknya tertangkap di tempat lain — server menghitung total
  lintas semua dokumen dan menandai over-receive (BR-5) — jadi yang terjadi adalah flag yang harus
  diperiksa admin, bukan data yang hilang. Penanganan balapan juga hanya sebatas tombol yang mati
  selama proses (`busy`), bukan transaksi atomik, sehingga ketukan ganda dalam hitungan milidetik
  pada perangkat yang sangat lambat secara teoretis masih bisa lolos.
- **Penanda "Manual" berhenti di perangkat.** Jalur "pilih item dari daftar PO" menghapus
  satu-satunya verifikasi fisik yang dimiliki alur ini — barcode yang cocok dengan barang di tangan —
  dan mitigasinya (flag sticky, penanda di layar review, saklar di Pengaturan) seluruhnya berjalan di
  PDT. Server tidak tahu bedanya, jadi pertanyaan seperti "berapa persen baris penerimaan yang tidak
  pernah discan?" **tidak bisa dijawab** dari data pusat. Menambahkannya nanti berarti menitipkan
  penanda di `pos_receive_item.memo` (mis. `PDT|PICK` di samping `PDT|OVER`); itu bisa dilakukan
  tanpa membatalkan apa pun, tapi data historis sebelum perubahan itu hilang untuk selamanya.
  Saklarnya juga per perangkat dan bisa dibalik operator mana pun — pencegah kekeliruan, bukan
  kontrol akses.
- Percobaan login online belum dibatasi (tanpa rate limit/lockout) dan password `sysuser` bersifat
  plaintext (legacy sistem admin).
