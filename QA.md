# Verifikasi Cericuit

Pengujian dilakukan di macOS arm64, Node.js 24.21.0, PostgreSQL 18.6, Chrome 159, dan WebKit 27.2. Alur mobile juga lulus pada WebKit. Chrome memakai konteks browser yang terisolasi dengan viewport HP. Profil jaringan paket TCP dijalankan menggunakan Linux netem di container khusus.

## Uji fungsional

- Unit dan integrasi mencakup CSV UTF-8, BOM, kutip, koma, baris ganda, duplikat, rollback, dan draf lama. Otorisasi HTTP mencakup login sekali pakai, hak akses lintas ruang, batas percobaan kode, pelaporan ruang publik, dan penghapusan akun.
- Uji WebSocket mencakup penolakan kursi ke-16, validasi giliran, voting serentak, suara ganda, pemain yang terlambat, jeda dan sambung ulang host, kedaluwarsa kursi aktif setelah 30 detik, pemain yang kembali ke akhir urutan, rotasi, pengeluaran pemain, penutupan, dan sesi baru. Pengujian terpisah menjalankan 10 ruang dan 20 klien serentak pada satu proses tanpa kartu tertukar. Uji kapasitas lain menjalankan 4 ruang penuh dengan total 60 klien dan 20 giliran dalam 6,831 detik. RTT p95 4 ms dari 300 sampel loopback, setiap ruang menolak kursi ke-16, dan tidak ada kartu berbeda.
- Uji tiga browser menahan satu patch WebSocket di satu klien. Klien memulihkan snapshot melalui sambungan yang sama dalam 58,46 ms hingga tombol Setuju aktif, lalu seluruh sesi maju tepat sekali.
- Uji crash menghentikan proses dengan SIGKILL, menyalakan proses baru, lalu memverifikasi ID kartu dan waktu mulai yang sama dari PostgreSQL. Sampel pada rangkaian akhir mencatat 21 ms untuk sambung ulang dan 82 ms untuk menyambung kembali setelah server siap. Angka kedua mengukur pemulihan sambungan setelah proses baru siap menerima permintaan.
- Sepuluh uji unit dan integrasi serta empat uji Playwright lulus, termasuk demo lokal yang berjalan tanpa WebSocket. Playwright menjalankan login, editor 320 px, autosave, pemuatan ulang, pratinjau impor, urungkan, lobi, tap dengan keyboard, voting, pergantian giliran, penutupan dan halaman tamu. Axe menjalankan aturan WCAG 2 A/AA dan 2.1 AA pada beranda, editor, dan kartu terbuka. Uji audio mengamati pembuatan node stereo dan nada Web Audio dengan musik dimatikan dan efek tetap aktif.
- Dockerfile berhasil membangun image. Compose menjalankan Caddy, PostgreSQL, dan aplikasi produksi. Permintaan ke `/healthz` membalas HTTP/2 200 melalui HTTPS dengan CA pengujian yang dipercaya, HSTS, dan CSP yang mengizinkan WSS origin yang sama. Audit dependensi produksi melaporkan 0 kerentanan pada saat uji.

## Pengukuran jaringan

| Profil | Sampel | Hasil |
| --- | --- | --- |
| Chrome lokal, 15 konteks | 5 pembukaan kartu | Kartu sama pada 15 konteks. Rangkaian akhir mencatat selisih buka p95 15,20 ms, ketukan hingga animasi mulai p95 244,85 ms, dan pemulihan setelah offline 171 ms. Dua rangkaian awal mencatat selisih buka p95 11,2–64,9 ms. |
| Netem 40 ms per jalur keluar, tanpa loss | 15 klien WS dan 105 ping | RTT p95 93 ms. Selisih waktu buka terjadwal 0 ms pada satu kartu. Pemulihan 309 ms, termasuk deteksi putus. |
| Netem 150 ms per jalur keluar, jitter 6 ms, loss 3% | 15 klien WS dan 105 ping | RTT p95 471–680 ms pada dua percobaan. Selisih buka terjadwal 5–8 ms. Percobaan dengan pengalihan jalur mencatat 1.095 ms dari putus hingga terhubung, termasuk deteksi putus. ID kursi dan kartu bertahan saat berpindah dari proxy yang dibatasi ke jalur langsung. |
| Tamu Chrome baru masuk saat animasi, relay 180 ms per arah | 3 konteks | Selisih buka 179,90 ms sebelum perbaikan dan 2,60–12,90 ms setelah posisi animasi ikut dikoreksi saat sampel jam pertama diterima. |
| Chrome dengan relay tambahan 28–46 ms per arah | 15 konteks, 5 pembukaan kartu | Semua kartu sama. Selisih buka maksimum 10,50 ms. Ketukan hingga gerak standar 217,75–221,19 ms. RTT p95 141,60 ms saat tenang dan 162,60 ms saat bermain pada satu mesin. Profil ini melampaui target RTT 120 ms. |

Playwright mengukur perubahan status kartu yang dirender dan waktu mulai Web Animations API di browser. Hasil netem dan uji beban memakai klien WebSocket Node untuk mengukur waktu transport dan selisih jadwal berdasar estimasi jam. Nyata pada level TCP, netem melaporkan 36 dan 49 paket dibuang pada dua percobaan berat. Jumlah aktual bervariasi walau probabilitas loss dikonfigurasi 3%.

## Uji beban dan ketahanan

Uji penerimaan membuka 15 sambungan, mencoba kursi ke-16, mengirim voting serentak pada tiap giliran, dan memeriksa urutan pemain serta kesamaan kartu. Perintah `npm run test:load` melaporkan hasil pada akhir pengujian. Sebanyak 1.000 giliran selesai dalam 23 menit 49 detik tanpa giliran ganda atau perbedaan kartu. Kursi ke-16 ditolak. Kelima belas klien tetap terhubung pada bagian penjagaan sesi hingga uji dihentikan atas arahan pengguna setelah sekitar 53 menit 47 detik. Hentian terencana ini terjadi sebelum ringkasan agregat uji 60 menit sempat dicetak. Pada 528 sampel proses server selama sebagian uji, penggunaan CPU tertinggi yang teramati 18,9% dan RSS tertinggi 106,81 MiB. Uji terpisah 10 giliran pada build terbaru menghasilkan RTT p95 1 ms, awal animasi terjadwal p95 183 ms dari ketukan, dan selisih jadwal buka p95 2,68 ms di loopback.

## Ulangi profil paket TCP

```sh
docker build -f tests/netem.Dockerfile -t cericuit-netem:qa tests
QA_NETEM=1 QA_NETEM_DELAY=40 QA_NETEM_LOSS=0 npx tsx --test tests/network.test.ts
QA_NETEM=1 npx tsx --test tests/network.test.ts
```

Docker harus dapat menjangkau server QA via `host.docker.internal`. Container proxy sementara memakai izin `NET_ADMIN` di namespace sendiri dan membuka port acak pada loopback, dengan pengaturan jaringan host tetap terpisah. Untuk uji lintas platform tanpa Docker, `npm test` menjalankan profil delay dan stall pada relay WebSocket.

## Pemeriksaan pada perangkat sasaran

Lingkungan ini belum mencakup 15 HP fisik, operator Indonesia, perpindahan radio Wi-Fi ke seluler, atau kunci layar OS. Playwright menguji mode offline dan pembekuan halaman Chromium. Uji netem menguji pemulihan dengan paket hilang dan perpindahan jalur TCP. Sebelum rilis publik, ulangi sampel pada host regional dan catat waktu, wilayah, operator, tipe sambungan, RTT, waktu ketuk ke mulai, variasi buka, dan waktu pulih. Simpan metrik tanpa isi pertanyaan.
