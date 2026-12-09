#!/usr/bin/env bash
# Setup satu perintah untuk EC2 Ubuntu (kompatibel AWS Free Tier & AWS Academy Learner Lab)
# Jalankan di EC2 Ubuntu:
#   S3_BUCKET="tvums-lake-anda" YOUTUBE_API_KEY="opsional" bash setup_ec2.sh
set -euo pipefail

S3_BUCKET="${S3_BUCKET:?Isi S3_BUCKET terlebih dahulu, misal: S3_BUCKET=tvums-lake-12345 bash setup_ec2.sh}"
AWS_REGION="${AWS_REGION:-ap-southeast-1}"
SOURCE="${SOURCE:-ytdlp}"
PORT="${PORT:-80}"

echo "==> 1/5 Install dependensi sistem & Python"
sudo apt-get update -y
sudo apt-get install -y python3-pip python3-venv

echo "==> 2/5 Buat virtualenv & install package"
python3 -m venv .venv
source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt -r dashboard/requirements.txt

echo "==> 3/5 Buat S3 bucket jika belum ada (${S3_BUCKET})"
if ! aws s3api head-bucket --bucket "${S3_BUCKET}" 2>/dev/null; then
  if [ "${AWS_REGION}" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "${S3_BUCKET}"
  else
    aws s3api create-bucket --bucket "${S3_BUCKET}" --region "${AWS_REGION}" \
      --create-bucket-configuration LocationConstraint="${AWS_REGION}"
  fi
fi

echo "==> 4/5 Jalankan pipeline pertama (tarik data asli @tvums -> S3)"
export S3_BUCKET AWS_REGION SOURCE
python aws_pipeline.py --bucket "${S3_BUCKET}" --source "${SOURCE}"

echo "==> 5/5 Pasang systemd service untuk dashboard publik di port ${PORT}"
WORKDIR="$(pwd)"
sudo tee /etc/systemd/system/tvums-dashboard.service >/dev/null <<EOF
[Unit]
Description=TV UMS Sentiment Dashboard (AWS S3)
After=network.target

[Service]
User=root
WorkingDirectory=${WORKDIR}/dashboard
Environment="DATA_BACKEND=s3"
Environment="S3_BUCKET=${S3_BUCKET}"
Environment="AWS_REGION=${AWS_REGION}"
Environment="PORT=${PORT}"
ExecStart=${WORKDIR}/.venv/bin/gunicorn --bind 0.0.0.0:${PORT} --workers 1 --threads 8 --timeout 120 app:app
Restart=always

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now tvums-dashboard

# Cron harian 01:00 UTC (= 08:00 WIB)
(crontab -l 2>/dev/null | grep -v "aws_pipeline.py"; echo "0 1 * * * cd ${WORKDIR} && S3_BUCKET=${S3_BUCKET} AWS_REGION=${AWS_REGION} SOURCE=${SOURCE} ${WORKDIR}/.venv/bin/python aws_pipeline.py --bucket ${S3_BUCKET} >> ${WORKDIR}/pipeline.log 2>&1") | crontab -

echo ""
echo "Selesai! Buka browser ke http://<PUBLIC-IP-EC2>:${PORT}"
