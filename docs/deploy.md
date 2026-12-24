# Cara Deploy StockOps

Deploy = memindahkan aplikasi dari laptop ke server. Selalu tiga bagian, berurutan:

| Bagian | Di mana | Hasilnya |
|---|---|---|
| **A. Buat rilis** | laptop | satu file paket (`.tgz`) dengan nomor versi |
| **B. Kirim paket** | laptop → server | file paket ada di server |
| **C. Pasang** | server | aplikasi versi baru jalan |

Selalu ke **staging** (tempat uji coba) dulu. Setelah dicoba dan benar, baru ke **produksi**.

## Data yang dipakai

| | Staging | Produksi |
|---|---|---|
| Alamat aplikasi | `https://incoming.asianbay.co.id/oxy-stockops-unclejo.staging/` | `https://incoming.asianbay.co.id/oxy-stockops-unclejo/` |
| Server | `192.168.10.99` (lewat VPN klien) | sama |
| Folder di server | `/home/oxy/web-server/oxy-stockops-staging-5005` | belum ada, lihat [Produksi](#produksi) |
| Nama proyek Docker | `stockops-staging-5005` | `stockops-production` |
| Database | `oxysystem_unclejo_trial` | `oxysystem_unclejo` |

Alamat server dan folder berasal dari catatan 3 Desember 2026. Kalau user SSH Anda bukan `oxy`,
ganti `oxy@` di perintah bawah.

Perintah bertanda **PowerShell** dijalankan di laptop, di folder proyek. Perintah bertanda **bash**
dijalankan di server. Jalankan satu per satu; kalau satu gagal, berhenti dan lihat
[Kalau ada error](#kalau-ada-error).

## Sebelum mulai

- VPN klien menyala.
- MySQL di laptop menyala (proses rilis menjalankan semua tes).
- Semua perubahan kode sudah di-commit.

---

## A. Buat rilis (laptop)

**A1.** Pindah ke branch utama.

```powershell
git switch main
```

**A2.** Pastikan bersih. Harus tertulis `nothing to commit, working tree clean`.

```powershell
git status
```

**A3.** Pakai akun GitHub pemilik repo (akun `solvastudio` tidak punya izin).

```powershell
gh auth switch --user Rama-Andika
```

**A4.** Kirim kode ke GitHub.

```powershell
git push
```

**A5.** Lihat rencana rilis. Perintah ini tidak mengubah apa pun. Cari tulisan `jalur:`.

```powershell
npm run release -- --dry-run
```

**A6.** Buat rilis, sesuai `jalur` di A5. Tekan **Enter** untuk menerima nomor versinya, lalu ketik
**yes**. Prosesnya beberapa menit.

Kalau jalurnya `first` atau `full` (rilis pertama atau ada fitur baru), buat versi calon:

```powershell
npm run release -- rc
```

Kalau jalurnya `fast` (hanya perbaikan kecil):

```powershell
npm run release
```

**A7.** Buat paket staging. Di akhir harus muncul `PAKET SIAP`.

```powershell
npm run release:pack -- staging
```

**A8.** Kembalikan akun GitHub.

```powershell
gh auth switch --user solvastudio
```

## B. Kirim paket ke server (laptop)

Satu perintah ini mengambil paket staging terbaru dan mengirimnya sebagai `paket.tgz`. Anda akan
diminta password SSH.

```powershell
scp (Get-ChildItem release-packages\*-staging-*.tgz | Sort-Object LastWriteTime | Select-Object -Last 1).FullName oxy@192.168.10.99:/home/oxy/web-server/oxy-stockops-staging-5005/paket.tgz
```

## C. Pasang di server

**C1.** Masuk ke server.

```powershell
ssh oxy@192.168.10.99
```

**C2.** Masuk ke folder staging.

```bash
cd /home/oxy/web-server/oxy-stockops-staging-5005
```

**C3.** Cek file pengaturan server.

```bash
ls stockops.env
```

Kalau muncul `No such file`, kerjakan dulu [Pertama kali saja](#pertama-kali-saja), lalu kembali ke
sini.

**C4.** Buat folder untuk versi baru (namanya otomatis dari tanggal dan jam).

```bash
REL=$(date +%Y%m%d-%H%M)
```

```bash
mkdir -p logs releases/$REL
```

**C5.** Buka paket ke folder itu, lalu masuk ke dalamnya.

```bash
tar -xzf paket.tgz -C releases/$REL
```

```bash
cd releases/$REL
```

**C6.** Siapkan Docker. Ulangi baris ini setiap kali Anda login ulang ke server.

```bash
export APP_UID=$(id -u) APP_GID=$(id -g)
```

**C7.** Pasang pustaka yang dibutuhkan (1–2 menit).

```bash
docker compose -p stockops-staging-5005 --env-file ../../stockops.env run --rm install
```

**C8.** *Hanya saat pertama kali memakai cara ini:* matikan container lama yang dibuat manual.
Jangan dihapus, supaya bisa dinyalakan lagi.

```bash
docker stop stockops-staging-5005
```

**C9.** Nyalakan versi baru.

```bash
docker compose -p stockops-staging-5005 --env-file ../../stockops.env up -d --force-recreate
```

**C10.** Lihat catatan server. Harus ada `StockOps [staging] berjalan di ...`.

```bash
docker compose -p stockops-staging-5005 --env-file ../../stockops.env logs --tail 50 app
```

**C11.** Pastikan aplikasi menjawab. Harus muncul `200`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$(grep '^PORT=' ../../stockops.env | cut -d= -f2)/oxy-stockops-unclejo.staging/"
```

**C12.** Buka alamat staging di browser, **login**, dan unduh data. Jangan lewati: kesalahan
password database baru ketahuan saat login, bukan saat server menyala.

**C13.** Di setiap PDT: buka aplikasi saat online, tekan banner **"Versi baru siap"**.

Selesai. Jangan hapus folder versi lama dulu; itu cadangan Anda.

---

## Pertama kali saja

Server butuh file `stockops.env` berisi pengaturan dan password. File ini dibuat sekali dan dipakai
semua versi berikutnya.

Cari file pengaturan dari pemasangan lama, supaya password dan kunci rahasianya bisa disalin:

```bash
find /home/oxy/web-server/oxy-stockops-staging-5005 -maxdepth 3 -name '*.env*'
```

Cari nomor port yang dipakai Nginx (program yang meneruskan alamat web ke aplikasi). Lihat angka
sesudah `127.0.0.1:` di baris `proxy_pass`:

```bash
grep -rn -A5 "oxy-stockops-unclejo.staging" /etc/nginx/sites-enabled/
```

Buat filenya:

```bash
nano /home/oxy/web-server/oxy-stockops-staging-5005/stockops.env
```

Isi seperti ini, ganti tiga nilai bertanda `<...>`:

```ini
PORT=<angka dari proxy_pass Nginx>
TZ=Asia/Makassar
APP_ENV=staging
STOCKOPS_BASE_PATH=/oxy-stockops-unclejo.staging

DB_HOST=host.docker.internal
DB_PORT=3310
DB_USER=oxy
DB_PASSWORD=<password database>
DB_NAME=oxysystem_unclejo_trial

CREDENTIAL_HMAC_SECRET=<kunci rahasia dari file lama>
ADMIN_APP_ID_INDEX=1
PDT_APP_ID_INDEX=2
SESSION_TTL_DAYS=7
CREDENTIAL_TTL_DAYS=30
RECEIVE_DOC_PREFIX=IN
LOG_TO_FILE=1
```

Simpan dengan `Ctrl+O`, `Enter`, lalu keluar dengan `Ctrl+X`. Lalu kunci filenya:

```bash
chmod 600 /home/oxy/web-server/oxy-stockops-staging-5005/stockops.env
```

> **Pakai kunci rahasia yang lama.** Kalau `CREDENTIAL_HMAC_SECRET` diganti, semua PDT harus login
> online ulang. Kalau memang belum punya, buat yang baru di laptop dengan
> `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

---

## Kolom database milik StockOps

Saat menyala, server menambahkan sendiri 3 kolom dan 2 indeks pada tabel `pos_receive` dan
`pos_transfer`. ERP tidak terganggu. User database di `stockops.env` harus punya hak `ALTER`,
`CREATE`, dan `INSERT` pada dua tabel itu.

Sesudah C9, cek log server:

```bash
docker compose -p stockops-staging-5005 logs app | grep "Kolom StockOps"
```

Yang dibaca baris paling bawah.

| Yang tertulis | Artinya |
|---|---|
| `Kolom StockOps dipasang (5 langkah).` | baru dipasang, beres |
| `Kolom StockOps sudah terpasang.` | sudah ada (atau dipasang DBA), beres |
| `Kolom StockOps belum bisa dipasang` | gagal; PDT bisa scan, tetapi belum bisa mengirim. Server mencoba lagi tiap menit |

Kalau gagal terus (biasanya user database tidak punya hak), minta DBA menjalankan
`scripts/sql/stockops-columns.sql`. File itu ada di repo, bukan di paket server.

Kembali ke versi lama **tidak perlu** menghapus kolom; versi lama mengabaikannya.

---

## Kembali ke versi lama

Dipakai kalau versi baru bermasalah. Di server:

```bash
cd /home/oxy/web-server/oxy-stockops-staging-5005/releases
```

```bash
ls
```

Masuk ke folder versi **sebelumnya** (ganti `<folder>` dengan nama dari `ls`):

```bash
cd <folder>
```

```bash
export APP_UID=$(id -u) APP_GID=$(id -g)
```

```bash
docker compose -p stockops-staging-5005 --env-file ../../stockops.env up -d --force-recreate
```

Kalau yang bermasalah adalah pemasangan pertama, belum ada folder sebelumnya. Nyalakan lagi
container lama:

```bash
docker compose -p stockops-staging-5005 --env-file ../../stockops.env down
```

```bash
docker start stockops-staging-5005
```

---

## Produksi

Kerjakan hanya setelah staging dicoba dan benar. **Jangan commit apa pun** di antara rilis calon
(`rc`) dan rilis produksi; kalau ada perubahan, ulangi dari A.

Di laptop, kalau tadi Anda membuat versi calon (`rc`):

```powershell
gh auth switch --user Rama-Andika
```

```powershell
npm run release
```

```powershell
gh auth switch --user solvastudio
```

Lalu buat paket produksi (kalau tadi jalurnya `fast`, langsung ke sini):

```powershell
npm run release:pack -- production
```

Kemudian ulangi bagian B dan C dengan nilai produksi:

| Di perintah staging | Ganti dengan |
|---|---|
| `*-staging-*.tgz` | `*-production-*.tgz` |
| `/home/oxy/web-server/oxy-stockops-staging-5005` | `/home/oxy/web-server/oxy-stockops-production` |
| `-p stockops-staging-5005` | `-p stockops-production` |
| `/oxy-stockops-unclejo.staging/` | `/oxy-stockops-unclejo/` |

Lewati C8 (produksi belum punya container lama).

Pertama kali memasang produksi, tambahan yang diperlukan:

1. Buat foldernya: `mkdir -p /home/oxy/web-server/oxy-stockops-production`
2. Buat `stockops.env` di folder itu seperti di [Pertama kali saja](#pertama-kali-saja), dengan
   `APP_ENV=production`, `STOCKOPS_BASE_PATH=/oxy-stockops-unclejo`,
   `DB_NAME=oxysystem_unclejo`, **port yang berbeda** dari staging, dan **kunci rahasia yang
   berbeda** dari staging.
3. Tambahkan blok produksi di Nginx: salin blok staging, ganti alamat dan port-nya. Selalu jalankan
   `sudo nginx -t` sebelum `sudo systemctl reload nginx`, karena Nginx itu juga melayani situs lain.

---

## Kalau ada error

| Pesan atau gejala | Sebabnya | Yang dilakukan |
|---|---|---|
| `Permission ... denied to solvastudio` | akun GitHub salah | jalankan A3, ulangi |
| Rilis berhenti: working tree tidak bersih | ada perubahan belum di-commit | commit dulu |
| Rilis berhenti di `test` | MySQL laptop mati, atau ada tes gagal | nyalakan MySQL; kalau tetap gagal, perbaiki kodenya |
| `APP_UID is not set` | C6 terlewat | jalankan C6, ulangi |
| `port is already allocated` | container lama masih menyala | `docker ps`, lalu `docker stop <nama>` |
| Gagal `mount` folder `logs` | folder `logs` belum ada | jalankan C4 |
| Halaman `404` | `STOCKOPS_BASE_PATH` di `stockops.env` tidak sama dengan paket | samakan, lalu ulangi C9 |
| Login gagal, log menulis `Konfigurasi produksi tidak aman` | kunci rahasia lemah, atau data database kosong | perbaiki `stockops.env`, lalu ulangi C9 |
| PDT menampilkan `Server belum siap menerima dokumen` | kolom database belum terpasang | lihat [Kolom database milik StockOps](#kolom-database-milik-stockops) |
| Sudah mengubah `stockops.env` tapi tidak berpengaruh | pengaturan hanya dibaca saat container dibuat | ulangi C9 (`restart` saja tidak cukup) |

---

## Yang masih harus diurus dengan klien

Keadaan per 3 Desember 2026; cek lagi sebelum dipakai di gudang.

1. **Sertifikat HTTPS.** Sertifikat server dibuat untuk `mail.asianbay.co.id`, bukan `incoming`.
   PDT akan menolaknya, sehingga tidak bisa login. Cek dari laptop; kalau muncul error
   `certificate`, belum beres:

   ```powershell
   curl.exe -I https://incoming.asianbay.co.id/oxy-stockops-unclejo.staging/
   ```

2. **Batas ukuran kiriman di Nginx** masih `20m`. PDT bisa mengirim sampai 32 MB sekaligus, jadi
   naikkan `client_max_body_size` menjadi `40m`.
3. **User database terlalu berkuasa.** `oxy` bisa mengubah semua database, termasuk produksi. Minta
   DBA membuat user khusus: `SELECT` pada `pos_purchase`, `pos_purchase_item`, `pos_receive`,
   `pos_receive_item`, `pos_item_master`, `pos_unit`, `vendor`, `pos_vendor_item`, `sysuser`,
   `document_history`, `segment`, `segment_detail`, `segment_user`, `pos_location`,
   `pos_transfer`, `pos_transfer_item`, `pos_stock`; `INSERT` pada `pos_receive`,
   `pos_receive_item`, `document_history`, `pos_transfer`, `pos_transfer_item`, `pos_stock`;
   `UPDATE` pada `pos_transfer`, `pos_transfer_item`; dan `ALTER`, `CREATE`, `INSERT` pada
   `pos_receive`, `pos_transfer` (untuk kolom StockOps).
4. **Cek data dan percepat database.** Minta DBA menjalankan `scripts/sql/stockops-indexes-check.sql`
   (hanya membaca). Angka hasil kueri terakhir **harus 0**; kalau tidak, jumlah "sudah diterima"
   bisa salah. Kalau 0, DBA boleh menjalankan `scripts/sql/stockops-indexes.sql` supaya sinkron
   jauh lebih cepat (bisa dibatalkan dengan `stockops-indexes-rollback.sql`).
