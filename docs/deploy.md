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
| Nama klien di perintah paket | `unclejo` | `unclejo` |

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

**A7.** Buat paket staging. Di akhir harus muncul `PAKET SIAP`. Kata `unclejo` adalah nama klien;
alamatnya diambil dari `scripts/deploy/clients.json`.

```powershell
npm run release:pack -- staging unclejo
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
semua versi berikutnya. Penjelasan tiap baris ada di `stockops.env.example`, yang ikut di dalam
paket. Hanya file di server inilah yang menyimpan password; laptop tidak perlu menyimpannya.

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

DB_HOST=host.docker.internal
DB_PORT=3310
DB_USER=oxy
DB_PASSWORD=<password database>
DB_NAME=oxysystem_unclejo_trial

CREDENTIAL_HMAC_SECRET=<kunci rahasia dari file lama>
LOG_TO_FILE=1
```

Simpan dengan `Ctrl+O`, `Enter`, lalu keluar dengan `Ctrl+X`. Lalu kunci filenya:

```bash
chmod 600 /home/oxy/web-server/oxy-stockops-staging-5005/stockops.env
```

> **Pakai kunci rahasia yang lama.** Kalau `CREDENTIAL_HMAC_SECRET` diganti, semua PDT harus login
> online ulang. Kalau memang belum punya, buat yang baru di laptop dengan
> `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

Sesudah itu, [cadangkan file ini](#cadangan-file-pengaturan).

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
npm run release:pack -- production unclejo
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
   `APP_ENV=production`, `DB_NAME=oxysystem_unclejo`, **port yang berbeda** dari staging, dan
   **kunci rahasia yang baru** (jangan memakai kunci staging). Cek port yang sudah terpakai dengan
   `docker ps`. Sesudah itu, [cadangkan file ini](#cadangan-file-pengaturan).
3. Tambahkan blok produksi di Nginx: salin blok staging, ganti alamat dan port-nya. Selalu jalankan
   `sudo nginx -t` sebelum `sudo systemctl reload nginx`, karena Nginx itu juga melayani situs lain.

---

## Klien baru

Alamat sub-folder ditentukan klien. **Sekali dipakai PDT, alamat itu tidak boleh diubah**: data di
PDT disimpan berdasarkan alamatnya, jadi penerimaan yang belum terkirim tidak akan terlihat lagi.

**Cek dulu sistem servernya**, sebelum menjanjikan pemasangan:

```bash
uname -r; cat /etc/os-release
```

Node.js 22 dibuat untuk Linux dengan kernel 4.18 dan glibc 2.28 ke atas (mis. Ubuntu 20.04 atau
AlmaLinux 8). Di server yang lebih lama, seperti CentOS 7:

- **tanpa Docker tidak bisa** dijalankan;
- **dengan Docker tidak didukung resmi**: mungkin jalan, jadi coba dulu sebelum menyanggupi.

CentOS 7 sendiri sudah tidak mendapat pembaruan keamanan; sampaikan itu ke klien.

Cara biasa (klien dicatat di repo):

1. Tambahkan klien di `scripts/deploy/clients.json`. Alamat ditulis dengan garis miring di depan,
   hanya huruf kecil, angka, titik, dan tanda hubung, dan tidak boleh sama dengan alamat lain:

   ```json
   "namaklien": { "staging": "/alamat.staging", "production": "/alamat" }
   ```

2. Tulis juga klien dan alamat yang sama di `tests/unit/deploy-clients.test.ts`, di bagian
   `never changes a path`. Tes itu gagal selama belum ditulis, dan sesudahnya mencegah alamatnya
   berubah tanpa sengaja.
3. Jalankan tes, lalu commit.

   ```powershell
   npx vitest run tests/unit/deploy-clients.test.ts
   ```

4. Buat rilis baru (bagian A). Ini perlu karena paket server hanya bisa dibuat dari rilis bertag,
   dan daftar klien ikut di dalam rilis.
5. Buat paketnya: `npm run release:pack -- staging namaklien`.

Kalau butuh paket dari rilis yang sudah ada, tanpa rilis baru, ganti nama klien dengan
`--base-path` (tanpa garis miring di depan). Periksa ejaannya dua kali, karena tidak ada yang
mengoreksi:

```powershell
npm run release:pack -- staging --base-path alamat.staging
```

Di server klien, tiap pemasangan punya **sendiri**: folder, `stockops.env`, port, nama proyek
Docker, kunci rahasia, dan database. Itu berlaku juga kalau beberapa klien menumpang di satu server.

### Nginx di server baru

Kalau server klien memakai httpd (Apache), lewati bagian ini dan ikuti
[httpd di server baru](#httpd-apache-di-server-baru).

Nginx meneruskan alamat web ke aplikasi. Tiap pemasangan butuh satu blok, diletakkan **di dalam**
blok `server { ... }` yang melayani https untuk domain klien. Ganti `<alamat>` (sama dengan di
`clients.json`, tanpa garis miring di depan) dan `<port>` (sama dengan `PORT` di `stockops.env`):

```nginx
location ^~ /<alamat>/ {
    proxy_pass http://127.0.0.1:<port>;
    proxy_set_header Host $host;
    client_max_body_size 40m;
}
```

- Jangan hapus `^~`. Tanpa itu, aturan file `.js` atau `.css` milik situs lain di server yang sama
  bisa mengambil alih, dan aplikasi tampil sebagai halaman kosong.
- `client_max_body_size` **wajib**: bawaan Nginx hanya `1m`, sedangkan PDT bisa mengirim sampai
  32 MB sekaligus. Kiriman yang ditolak dicoba lagi dengan isi yang sama, jadi tidak pernah masuk.
- Jangan menambahkan `/` atau apa pun sesudah `<port>` di `proxy_pass`. Aplikasi butuh alamat
  lengkapnya; tanpa itu halaman utama berputar-putar dan tidak terbuka.

Periksa dulu, lalu muat ulang:

```bash
sudo nginx -t
```

```bash
sudo systemctl reload nginx
```

### httpd (Apache) di server baru

Sama tugasnya dengan Nginx: meneruskan alamat web ke aplikasi. Tiap pemasangan butuh satu blok,
diletakkan **di dalam** blok `<VirtualHost *:443>` domain klien. Cari file yang memuatnya:

```bash
grep -rn "VirtualHost" /etc/httpd/
```

Ganti `<alamat>` (sama dengan di `clients.json`, tanpa garis miring di depan) dan `<port>` (sama
dengan `PORT` di `stockops.env`):

```apache
<Location "/<alamat>">
    ProxyPass "http://127.0.0.1:<port>/<alamat>"
    ProxyPreserveHost On
</Location>
```

- Jangan menambahkan garis miring di akhir `<alamat>`. Dengan bentuk di atas, alamat tanpa garis
  miring di ujung juga sampai ke aplikasi.
- Alamat di `ProxyPass` harus diakhiri `<alamat>` yang sama, supaya aplikasi menerima alamat
  lengkapnya.
- Batas ukuran kiriman tidak perlu diatur: httpd tidak membatasi kiriman yang diteruskan (PDT bisa
  mengirim sampai 32 MB sekaligus). Kalau tetap muncul `413`, biasanya ada modul keamanan seperti
  `mod_security`; minta pengelola server menaikkan batasnya.

Pastikan modul penerus alamat aktif. Harus muncul `proxy_module` dan `proxy_http_module`:

```bash
httpd -M | grep proxy
```

Di server keluarga Red Hat (CentOS, AlmaLinux, Rocky), pengaman bawaan bernama SELinux bisa melarang
web server menghubungi aplikasi, sehingga muncul `503`. Perintah berikut mengizinkannya untuk
seluruh web server, jadi minta persetujuan pengelola server dulu (berlaku juga kalau memakai Nginx):

```bash
sudo setsebool -P httpd_can_network_connect 1
```

Periksa dulu, lalu muat ulang:

```bash
sudo apachectl configtest
```

```bash
sudo systemctl reload httpd
```

Di Ubuntu atau Debian namanya `apache2`: filenya di `/etc/apache2/`, modul dinyalakan dengan
`sudo a2enmod proxy proxy_http`, dan muat ulangnya `sudo systemctl reload apache2`.

---

## Tanpa Docker (systemd)

Dipakai kalau server klien tidak punya Docker. Hanya Linux. **Langkah ini belum pernah diuji di
server sungguhan**; coba dulu di staging.

Syarat: Node.js 22.12 atau lebih baru sudah dipasang oleh pemilik server, dan ada Nginx atau httpd yang
melayani https di depan aplikasi. Pengaturannya ada di [Nginx di server baru](#nginx-di-server-baru)
atau [httpd di server baru](#httpd-apache-di-server-baru).

Susunan folder (ganti `<folder deploy>` dengan path lengkapnya):

```text
<folder deploy>/
  stockops.env      pengaturan, chmod 600
  logs/             berkas log
  releases/<rilis>/ isi paket, satu folder per versi
  current           penunjuk ke rilis yang dipakai
```

`stockops.env` dibuat dari `stockops.env.example`. Bedanya dengan Docker: `DB_HOST=127.0.0.1`
(kalau database di server yang sama), dan `LOG_DIR=<folder deploy>/logs`.

Pasang versi baru, dijalankan di `<folder deploy>`:

```bash
REL=$(date +%Y%m%d-%H%M)
```

```bash
mkdir -p logs releases/$REL
```

```bash
tar -xzf paket.tgz -C releases/$REL
```

```bash
(cd releases/$REL && npm ci --omit=dev)
```

```bash
ln -sfn releases/$REL current
```

Tiap pemasangan punya **nama layanan sendiri**: `stockops-<klien>-<lingkungan>`, misalnya
`stockops-unclejo-staging`. Nama yang sama akan menimpa pemasangan lain di server itu. Ganti
`<klien>` dan `<lingkungan>` di nama file, di isinya, dan di semua perintah di bawah.

Pertama kali saja, buat file `/etc/systemd/system/stockops-<klien>-<lingkungan>.service` (butuh hak
`sudo`):

```ini
[Unit]
Description=StockOps (<klien> <lingkungan>)
After=network.target

[Service]
User=<user server>
WorkingDirectory=<folder deploy>/current
EnvironmentFile=<folder deploy>/stockops.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node scripts/serve.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Lokasi `node` bisa berbeda; cek dengan `which node`.

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable stockops-<klien>-<lingkungan>
```

Setiap ganti versi (termasuk yang pertama), nyalakan ulang lalu lihat catatannya:

```bash
sudo systemctl restart stockops-<klien>-<lingkungan>
```

```bash
journalctl -u stockops-<klien>-<lingkungan> -n 50 --no-pager
```

Kembali ke versi lama: jalankan `ln -sfn releases/<rilis lama> current`, lalu `restart`.

Tanpa Docker, aplikasi menerima koneksi dari semua jaringan server. Tutup port-nya di firewall
supaya hanya web server (Nginx atau httpd) yang bisa mengaksesnya.

Jangan menjalankan aplikasi dengan `nohup` atau `npm start` biasa: ia tidak menyala lagi setelah
server restart, dan berkas keluarannya tumbuh tanpa batas.

---

## Cadangan file pengaturan

Kalau server rusak atau diganti, `stockops.env` ikut hilang. Simpan salinannya di password manager,
**satu catatan per klien per lingkungan**, dan perbarui setiap kali isinya berubah. Jangan menyimpan
salinannya di folder proyek, di chat, atau di email.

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
| Halaman `404` | alamat di paket tidak sama dengan alamat di Nginx atau httpd, atau `stockops.env` memuat `STOCKOPS_BASE_PATH` yang berbeda | hapus baris `STOCKOPS_BASE_PATH` lalu ulangi C9; kalau masih 404, buat paket dengan nama klien yang benar |
| `GAGAL: isi salah satu: nama klien atau --base-path` | perintah paket tidak menyebut klien | tambahkan nama klien, mis. `unclejo` |
| `GAGAL: klien "..." tidak ada di scripts/deploy/clients.json` | salah ketik, atau klien belum dicatat | lihat [Klien baru](#klien-baru) |
| Halaman `503` di server httpd | aplikasi tidak menyala, atau SELinux melarang web server menghubunginya | cek log aplikasi; lihat [httpd di server baru](#httpd-apache-di-server-baru) |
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
