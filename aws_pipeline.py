"""Pipeline analitik sentimen komentar TV UMS untuk AWS (S3 + Lambda / EC2).

Menarik komentar publik asli dari kanal YouTube @tvums (via yt-dlp atau
YouTube Data API v3), membersihkan data, melabeli sentimen berbasis kamus,
memverifikasi 5 titik periksa N, lalu menyimpan Bronze JSONL, Gold CSV,
audit result.json, dan snapshot serving ke Amazon S3 (atau folder lokal).
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path[:0] = [str(ROOT / "common"), str(ROOT / "cleaner"), str(ROOT / "ingest")]

from cleaning import clean_record  # noqa: E402
from sentiment import Lexicon, label  # noqa: E402
from sources import fetch_comments  # noqa: E402


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def run_pipeline(
    s3_bucket: str | None = None,
    out_dir: str | None = None,
    source: str | None = None,
    channel: str = "@tvums",
    max_videos: int = 50,
    max_comments_per_video: int = 50,
    order: str = "relevance",
    api_key: str | None = None,
    local_jsonl: str | None = None,
) -> dict:
    now = _utc_now()
    run_id = now.strftime("%Y%m%dT%H%M%SZ")
    fetched_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    api_key = api_key or os.environ.get("YOUTUBE_API_KEY") or None
    source = source or os.environ.get("SOURCE") or ("youtube_api" if api_key else "ytdlp")

    cfg = {
        "source": source,
        "channel": channel,
        "max_videos": max_videos,
        "max_comments_per_video": max_comments_per_video,
        "order": order,
    }

    if local_jsonl:
        bronze_rows = [
            json.loads(line)
            for line in Path(local_jsonl).read_text("utf-8").splitlines()
            if line.strip()
        ]
        per_video_map: dict[str, dict] = {}
        for r in bronze_rows:
            vid = r["video_id"]
            if vid not in per_video_map:
                per_video_map[vid] = {"video_id": vid, "title": r.get("video_title", vid), "comments": 0, "error": None}
            per_video_map[vid]["comments"] += 1
        per_video = list(per_video_map.values())
        errors: list[str] = []
        source = bronze_rows[0].get("source", "local") if bronze_rows else "local"
    else:
        per_video, raw_rows, errors = fetch_comments(cfg, api_key=api_key)
        bronze_rows = [
            {**r, "run_id": run_id, "fetched_at": fetched_at, "source": source}
            for r in raw_rows
        ]

    n_source = len(bronze_rows)
    dates = [r["comment_date"] for r in bronze_rows if r.get("comment_date")]
    summary = {
        "run_id": run_id,
        "fetched_at": fetched_at,
        "source": source,
        "channel": channel,
        "max_videos": max_videos,
        "max_comments_per_video": max_comments_per_video,
        "videos_seen": len(per_video),
        "videos_processed": sum(1 for v in per_video if not v.get("error")),
        "videos_with_comments": sum(1 for v in per_video if v.get("comments", 0) > 0),
        "comments": n_source,
        "earliest_comment_date": min(dates) if dates else None,
        "latest_comment_date": max(dates) if dates else None,
        "per_video": per_video,
        "errors": errors,
    }

    # Cleaning & deduplication (Silver)
    cleaned, rejected = [], []
    for ev in bronze_rows:
        ok, rec = clean_record(ev)
        (cleaned if ok else rejected).append(rec)

    bronze_ids = {r["comment_id"] for r in bronze_rows}
    silver, seen = [], set()
    for r in cleaned:
        cid = r["comment_id"]
        if cid in bronze_ids and cid not in seen:
            seen.add(cid)
            silver.append(r)

    # Sentiment labeling & aggregation (Gold)
    lex = Lexicon.from_csv()
    gold = Counter((r["comment_date"], r["video_id"], label(r["text"], lex)) for r in silver)

    csv_buf = io.StringIO()
    writer = csv.writer(csv_buf)
    writer.writerow(["run_id", "date", "video_id", "sentiment", "count"])
    for (d, v, s), c in sorted(gold.items()):
        writer.writerow([run_id, d, v, s, c])
    csv_text = csv_buf.getvalue()
    csv_total = sum(int(r["count"]) for r in csv.DictReader(io.StringIO(csv_text)))

    titles = {v["video_id"]: v["title"] for v in per_video}
    daily_records = [
        {
            "date": d,
            "video_id": v,
            "video_title": titles.get(v, v),
            "sentiment": s,
            "count": c,
            "run_id": run_id,
        }
        for (d, v, s), c in sorted(gold.items())
    ]
    serving_total = sum(r["count"] for r in daily_records)

    audit = {
        "run_id": run_id,
        "source_n": n_source,
        "raw_lines": len(bronze_rows),
        "raw_unique_ids": len(bronze_ids),
        "cleaned_unique": len(silver),
        "rejected": len(rejected),
        "csv_total": csv_total,
        "serving_total": serving_total,
        "snapshot_comments": serving_total,
    }
    ok_all = all(
        audit[k] == n_source
        for k in ("raw_lines", "raw_unique_ids", "cleaned_unique", "csv_total", "serving_total")
    )
    audit.update(
        status="OK" if ok_all else "MISMATCH",
        verified_at=fetched_at,
        message=f"N={n_source} raw={len(bronze_rows)} cleaned={len(silver)} csv={csv_total} serving={serving_total}",
    )

    batch_meta = {
        "run_id": run_id,
        "fetched_at": fetched_at,
        "source": source,
        "channel": channel,
        "max_videos": max_videos,
        "max_comments_per_video": max_comments_per_video,
        "videos_seen": summary["videos_seen"],
        "videos_processed": summary["videos_processed"],
        "videos_with_comments": summary["videos_with_comments"],
        "comments": n_source,
        "earliest_comment_date": summary["earliest_comment_date"],
        "latest_comment_date": summary["latest_comment_date"],
        "ingest_errors": len(errors),
        "model": "kamus v1 (AWS S3 + Lambda)",
    }

    bronze_jsonl = "\n".join(json.dumps(r, ensure_ascii=False) for r in bronze_rows)
    summary_json = json.dumps(summary, ensure_ascii=False, indent=2)
    result_json = json.dumps(audit, ensure_ascii=False, indent=2)

    prev_audits: list[dict] = []
    if s3_bucket:
        import boto3
        from botocore.exceptions import ClientError

        s3 = boto3.client("s3")
        serving_key = os.environ.get("S3_SERVING_KEY", "serving/dashboard_data.json")
        try:
            old_obj = s3.get_object(Bucket=s3_bucket, Key=serving_key)
            old_data = json.loads(old_obj["Body"].read().decode("utf-8"))
            prev_audits = (old_data.get("audit") or [])[:13]
        except ClientError:
            pass

        serving_payload = {
            "platform": "aws",
            "daily": daily_records,
            "batch": batch_meta,
            "audit": [audit, *prev_audits],
        }
        serving_json = json.dumps(serving_payload, ensure_ascii=False, indent=1)

        uploads = [
            (f"bronze/comments/{run_id}/comments.jsonl", bronze_jsonl, "application/x-ndjson"),
            (f"bronze/summary/{run_id}/source-summary.json", summary_json, "application/json"),
            (f"gold/{run_id}/sentiment_daily.csv", csv_text, "text/csv; charset=utf-8"),
            (f"runs/{run_id}/result.json", result_json, "application/json"),
            (serving_key, serving_json, "application/json"),
        ]
        for key, body, ctype in uploads:
            s3.put_object(Bucket=s3_bucket, Key=key, Body=body.encode("utf-8"), ContentType=ctype)

    if out_dir or not s3_bucket:
        out = Path(out_dir or (ROOT / "out"))
        out.mkdir(parents=True, exist_ok=True)
        serving_payload = {
            "platform": "aws",
            "daily": daily_records,
            "batch": batch_meta,
            "audit": [audit, *prev_audits],
        }
        (out / "comments.jsonl").write_text(bronze_jsonl, "utf-8")
        (out / "source-summary.json").write_text(summary_json, "utf-8")
        (out / "sentiment_daily.csv").write_text(csv_text, "utf-8")
        (out / "result.json").write_text(result_json, "utf-8")
        (out / "dashboard_data.json").write_text(
            json.dumps(serving_payload, ensure_ascii=False, indent=1), "utf-8"
        )

    return {"run_id": run_id, "status": audit["status"], "comments": n_source, "videos": summary["videos_with_comments"]}


def lambda_handler(event, context):  # noqa: ARG001
    res = run_pipeline(
        s3_bucket=os.environ["S3_BUCKET"],
        source=os.environ.get("SOURCE"),
        channel=os.environ.get("CHANNEL_HANDLE", "@tvums"),
        max_videos=int(os.environ.get("MAX_VIDEOS", "50")),
        max_comments_per_video=int(os.environ.get("MAX_COMMENTS_PER_VIDEO", "50")),
        order=os.environ.get("COMMENT_ORDER", "relevance"),
    )
    return {"statusCode": 200, "body": json.dumps(res)}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Jalankan pipeline sentimen TV UMS untuk AWS S3 / lokal")
    p.add_argument("--bucket", default=os.environ.get("S3_BUCKET", ""), help="Nama bucket S3 tujuan")
    p.add_argument("--out-dir", default="", help="Folder output lokal (opsional)")
    p.add_argument("--source", default=None, choices=["ytdlp", "youtube_api"])
    p.add_argument("--channel", default=os.environ.get("CHANNEL_HANDLE", "@tvums"))
    p.add_argument("--max-videos", type=int, default=int(os.environ.get("MAX_VIDEOS", "50")))
    p.add_argument("--max-comments", type=int, default=int(os.environ.get("MAX_COMMENTS_PER_VIDEO", "50")))
    p.add_argument("--local-jsonl", default="", help="Pakai file JSONL lokal untuk uji tanpa internet")
    args = p.parse_args()

    result = run_pipeline(
        s3_bucket=args.bucket or None,
        out_dir=args.out_dir or None,
        source=args.source,
        channel=args.channel,
        max_videos=args.max_videos,
        max_comments_per_video=args.max_comments,
        local_jsonl=args.local_jsonl or None,
    )
    print(json.dumps(result, ensure_ascii=False))
