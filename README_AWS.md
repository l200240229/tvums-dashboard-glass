# Pipeline Analitik Sentimen TV UMS di AWS

Versi AWS dari pipeline analitik sentimen komentar YouTube `@tvums` dengan **5 titik rekonsiliasi N** dan dashboard **Glassmorphism**.

## Arsitektur AWS
- **Ingest & Processing**: `aws_pipeline.py` (bisa dijalankan sebagai **AWS Lambda + EventBridge** atau **Cron di EC2**)
- **Data Lake & Serving**: **Amazon S3**
  - `bronze/comments/<run_id>/comments.jsonl` (komentar mentah)
  - `bronze/summary/<run_id>/source-summary.json`
  - `gold/<run_id>/sentiment_daily.csv` (file CSV agregat siap buka di Excel)
  - `runs/<run_id>/result.json` (audit rekonsiliasi 5 checkpoint N)
  - `serving/dashboard_data.json` (snapshot yang dibaca dashboard)
- **Dashboard Publik**: Flask + Gunicorn (`dashboard/app.py`) di **EC2 (`t2.micro` / `t3.micro`)** atau **AWS App Runner**.

---

## Cara Deploy ke AWS (Cocok untuk AWS Academy Learner Lab & AWS Free Tier)

1. **Buat EC2 Instance (Ubuntu 22.04/24.04, `t2.micro` / `t3.micro`)**
   - Di **Security Group**, buka inbound **HTTP (port 80)** atau **Custom TCP (8080)** dari `0.0.0.0/0`.
   - Di **AWS Academy Learner Lab**, pasang IAM Instance Profile **`LabInstanceProfile`** pada EC2 agar otomatis punya akses S3. (Jika pakai AWS biasa, pasang IAM Role dengan izin `AmazonS3FullAccess` atau jalankan `aws configure`).

2. **Upload `tvums-aws/` ke EC2 lalu jalankan:**
   ```bash
   cd tvums-aws
   S3_BUCKET="tvums-lake-<nim-atau-id-unik>" bash setup_ec2.sh
   ```
   > Jika ingin memakai YouTube Data API v3 (lebih stabil dari IP cloud), tambahkan `SOURCE="youtube_api" YOUTUBE_API_KEY="AIza..."` di depan perintah di atas.

3. **Akses Publik**
   - Buka `http://<Public-IP-EC2>` di browser.
   - File CSV hasil agregasi bisa dicek di S3 bucket `s3://<S3_BUCKET>/gold/<run_id>/sentiment_daily.csv` atau langsung klik tombol **Ekspor** di dashboard.

---

## Uji Lokal dengan Data Asli `@tvums` (Tanpa AWS)
```bash
pip install -r requirements.txt -r dashboard/requirements.txt
python aws_pipeline.py --source ytdlp
python dashboard/app.py
```
Buka `http://127.0.0.1:8080/` — dashboard akan menampilkan komentar asli kanal `@tvums` dari `out/dashboard_data.json`.
