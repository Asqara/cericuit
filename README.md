<p align="center">
  <img src="public/assets/cuit.svg" alt="Cuit, maskot Cericuit" width="116">
</p>

<h1 align="center">Cericuit</h1>

<p align="center"><strong>Satu kartu, banyak cerita.</strong></p>

<p align="center">
  <a href="https://github.com/Asqara/cericuit/actions/workflows/quality.yml"><img src="https://github.com/Asqara/cericuit/actions/workflows/quality.yml/badge.svg" alt="Status CI dan publikasi container"></a>
  <a href="https://github.com/users/Asqara/packages/container/package/cericuit"><img src="https://img.shields.io/badge/GHCR-linux%2Famd64%20%7C%20linux%2Farm64-49183C" alt="Container untuk AMD64 dan ARM64"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-yellow" alt="Lisensi MIT"></a>
</p>

Cericuit adalah permainan kartu percakapan untuk **2–15 orang** yang bisa di-host sendiri. Host menyiapkan koleksi pertanyaan dan membagikan undangan. Tamu cukup memilih nama dan avatar. Pemain menarik kartu, bercerita secara lisan, lalu bergiliran setelah pendengar memberi persetujuan.

[Mulai lokal](#mulai-lokal) · [Deployment](#deployment) · [Arsitektur](#arsitektur) · [Pengujian](#pengujian) · [Kontribusi](#kontribusi)

## Fitur

- **Ruang publik dan privat.** Bagikan tautan atau kode undangan, temukan ruang publik, dan kelola sesi sebagai host.
- **Multiplayer real-time.** Server mengendalikan giliran, undian kartu, ambang persetujuan, dan pemulihan sesi melalui satu WebSocket per pemain.
- **Koleksi pertanyaan.** Susun kartu di editor, simpan draf otomatis, atau impor CSV dengan pratinjau. Sesi aktif memakai versi koleksi saat permainan dimulai.
- **Pengalaman mobile.** Animasi kartu 3D tersinkron, reaksi, musik, efek gacha stereo, navigasi keyboard, dan mode pengurangan gerak.
- **Akun dan moderasi.** Host masuk dengan tautan email sekali pakai. Tamu dapat ikut tanpa akun. Host bisa merotasi undangan dan mengeluarkan pemain.

## Mulai lokal

Siapkan **Node.js 24**, **PostgreSQL 18**, dan **SMTP**. Untuk pengembangan, penangkap email seperti Mailpit memudahkan pengujian login.

```sh
git clone https://github.com/Asqara/cericuit.git
cd cericuit
cp .env.example .env
npm ci
```

1. Siapkan database dan akun dengan hak menjalankan migrasi. Jika memakai PostgreSQL lokal, jalankan `createuser --pwprompt cericuit` dan `createdb --owner cericuit cericuit`, lalu sesuaikan `DATABASE_URL`.
2. Isi `APP_ORIGIN`, variabel SMTP, dan `SESSION_SECRET` di `.env`. Buat secret dengan `openssl rand -hex 32`.
3. Jalankan `npm run dev`, lalu buka [localhost:3000](http://localhost:3000). Server menerapkan migrasi saat mulai. Buka tautan dari kotak masuk SMTP untuk login sebagai host.

Demo lokal tersedia di [localhost:3000/demo.html](http://localhost:3000/demo.html) untuk mencoba animasi dan alur permainan dengan pemain simulasi.

## Deployment

Image produksi tersedia di [GitHub Container Registry](https://github.com/users/Asqara/packages/container/package/cericuit) untuk `linux/amd64` dan `linux/arm64`.

```sh
docker pull ghcr.io/asqara/cericuit:latest
```

GitHub Actions menjalankan typecheck, build, tes integrasi PostgreSQL, dan tes browser. Push yang lulus ke `main` menerbitkan tag `latest` dan tag SHA commit. Git tag semver seperti `v1.2.3` juga menerbitkan tag image `1.2.3`. Pull request menjalankan verifikasi dan build container untuk review.

[Compose](compose.yaml) menyiapkan aplikasi, PostgreSQL, serta Caddy untuk HTTPS dan WebSocket. Lihat [panduan deployment](docs/deployment.md) untuk konfigurasi domain, SMTP, backup, dan pembaruan image.

## Arsitektur

| Direktori | Tanggung jawab |
| --- | --- |
| [`src/`](src/) | UI React, editor koleksi, koneksi klien, animasi kartu, dan audio |
| [`server/`](server/) | API Express, autentikasi email, dan permainan WebSocket |
| [`shared/`](shared/) | Tipe protokol dan parsing CSV |
| [`db/migrations/`](db/migrations/) | Skema PostgreSQL dan riwayat migrasi |
| [`tests/`](tests/) | Uji unit, integrasi, browser, kapasitas, dan jaringan |

Server mengurutkan aksi per ruang dan menyimpan perubahan sebelum menyiarkan patch bernomor. ID perintah mendukung deduplikasi, sedangkan snapshot penuh memulihkan klien setelah sambungan putus atau urutan patch terlewat. PostgreSQL menyimpan status permainan dan salinan koleksi sesi. Jalankan satu replika aplikasi per database. Satu proses dapat menangani banyak ruang independen.

## Pengujian

```sh
npm run typecheck
npm run build

export QA_DATABASE_URL=postgresql://localhost/postgres
npm test
npx playwright install chromium
npm run test:e2e
npm run test:capacity
```

Tes integrasi membuat database sementara dan membutuhkan akun pengujian dengan hak membuat database. Uji ketahanan penuh dapat dijalankan dengan `npm run test:load`. Lihat [laporan QA](QA.md) untuk hasil pengukuran dan cara mengulangi profil jaringan.

## Kontribusi

Buka [issue](https://github.com/Asqara/cericuit/issues) untuk melaporkan masalah atau mengusulkan perubahan. Untuk bug, sertakan cara mengulang, hasil yang diharapkan, browser, dan ukuran layar. Jalankan typecheck, build, dan tes yang relevan sebelum mengirim pull request.

## Lisensi

Kode dan dokumentasi Cericuit tersedia di bawah [Lisensi MIT](LICENSE). Font Nunito disertakan dengan [SIL Open Font License 1.1](public/assets/nunito-OFL.txt).
