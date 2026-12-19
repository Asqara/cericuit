# Deployment Cericuit

Pilih host atau penyedia container dekat pemain di Indonesia dan tempatkan database di wilayah yang sama. Jalankan **satu replika proses aplikasi per database**. PostgreSQL advisory lock menegakkan satu pemilik runtime, sementara banyak room dapat berjalan secara independen dalam proses itu. Gunakan PostgreSQL terkelola bila tersedia. Multi-replika aktif dan failover tanpa jeda memerlukan desain ownership antarnode terpisah.

1. Arahkan DNS `CERICUIT_DOMAIN` ke host. Siapkan akses masuk port 80 dan 443 untuk HTTPS otomatis Caddy.
2. Salin `.env.example` ke `.env`. Buat nilai berbeda untuk `SESSION_SECRET` dan `DB_PASSWORD` dengan `openssl rand -hex 32`. `DB_PASSWORD` untuk Compose harus aman dipakai di URL. Isi SMTP produksi dengan server yang mendukung TLS dan identitas pengirim yang sudah diverifikasi. Compose mengharuskan TLS untuk SMTP.
3. Pilih sumber image. Pilihan pertama menarik image yang sudah diterbitkan oleh GitHub Actions. Tambahkan `CERICUIT_IMAGE=ghcr.io/asqara/cericuit:latest` ke `.env`, lalu jalankan perintah berikut. Gunakan tag versi atau digest untuk rilis yang reproducible.

   ```sh
   docker compose config --quiet
   docker compose pull
   docker compose up -d --no-build
   ```

   Untuk membangun sendiri dari source, biarkan `CERICUIT_IMAGE` kosong dan jalankan:

   ```sh
   docker compose config --quiet
   docker compose up -d --build
   docker compose ps
   docker compose logs --tail=100 app
   ```

4. Buka `https://<domain>/healthz`. Uji pengiriman email, login, WebSocket dan satu undangan dari perangkat di luar host. Endpoint `/healthz` memeriksa akses PostgreSQL.
5. Cadangkan PostgreSQL secara berkala dan uji restore di instance terpisah. Simpan volume Caddy untuk sertifikat. Saat memperbarui aplikasi, biarkan klien menyambung ulang setelah replika baru siap. Ambil cadangan sebelum memasang migrasi baru.

Jika memakai reverse proxy lain, teruskan `Upgrade` WebSocket di `/ws`, tetapkan timeout idle di atas heartbeat, set origin HTTPS yang sama dengan browser, dan atur `TRUST_PROXY_HOPS` sesuai jumlah proxy tepercaya. Gunakan jalur jaringan internal untuk aplikasi dan database.

### Laporan ruang publik

Akun operator database yang berwenang dapat meninjau antrean berikut. Batasi akses karena laporan dapat berisi data yang diketik pemain.

```sql
SELECT id, session_id, reason, created_at
FROM room_reports
WHERE reviewed_at IS NULL
ORDER BY created_at
LIMIT 100;
```

Set `reviewed_at` setelah tindak lanjut. Pelaporan menyimpan satu laporan per identitas per sesi. Penghapusan ruang dapat melepaskan kaitan sesi dari laporan yang masih perlu ditinjau.
