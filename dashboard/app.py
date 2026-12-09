"""Dashboard sentimen TV UMS untuk AWS (membaca snapshot serving dari Amazon S3).

DATA_BACKEND=s3 (default) | sample (baca out/dashboard_data.json untuk uji lokal)
"""
from __future__ import annotations

import json
import os
import threading
import time
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

HERE = Path(__file__).resolve().parent
S3_BUCKET = os.environ.get("S3_BUCKET", "")
S3_SERVING_KEY = os.environ.get("S3_SERVING_KEY", "serving/dashboard_data.json")
AWS_REGION = os.environ.get("AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "ap-southeast-1"))
BACKEND = os.environ.get("DATA_BACKEND", "s3" if S3_BUCKET else "sample")
CACHE_TTL = int(os.environ.get("CACHE_TTL_SECONDS", "300"))
SENTIMENTS = ("positif", "netral", "negatif")

app = Flask(__name__, static_folder=str(HERE / "static"), static_url_path="/static")
_cache: dict = {"at": 0.0, "data": None}
_lock = threading.Lock()


def _load_s3() -> dict:
    import boto3

    if not S3_BUCKET:
        raise RuntimeError("S3_BUCKET belum diset untuk DATA_BACKEND=s3")
    s3 = boto3.client("s3", region_name=AWS_REGION)
    obj = s3.get_object(Bucket=S3_BUCKET, Key=S3_SERVING_KEY)
    return json.loads(obj["Body"].read().decode("utf-8"))


def _load_sample() -> dict:
    sample_name = os.environ.get("SAMPLE_FILE", "dashboard_data.json")
    candidates = [
        HERE / sample_name,
        HERE.parent / "out" / sample_name,
        HERE / "sample_data.json",
    ]
    for path in candidates:
        if path.exists():
            return json.loads(path.read_text("utf-8"))
    raise FileNotFoundError(f"Data lokal tidak ditemukan di: {', '.join(str(p) for p in candidates)}")


def load_data(force: bool = False) -> dict:
    with _lock:
        if force or _cache["data"] is None or time.time() - _cache["at"] > CACHE_TTL:
            _cache["data"] = _load_sample() if BACKEND == "sample" else _load_s3()
            _cache["at"] = time.time()
        return _cache["data"]


def summarize(data: dict, video: str | None, start: str | None, end: str | None,
              sentiment_filter: str | None = None) -> dict:
    all_rows = data.get("daily") or []
    titles = {}
    total_batch_comments = 0
    for r in all_rows:
        titles.setdefault(r["video_id"], r.get("video_title") or r["video_id"])
        total_batch_comments += int(r["count"])

    rows = [
        r for r in all_rows
        if (not video or r["video_id"] == video)
        and (not start or r["date"] >= start)
        and (not end or r["date"] <= end)
        and (not sentiment_filter or r["sentiment"] == sentiment_filter)
    ]

    totals = defaultdict(int)
    monthly = defaultdict(lambda: defaultdict(int))
    per_video = defaultdict(lambda: defaultdict(int))
    weekday = {i: defaultdict(int) for i in range(7)}

    for r in rows:
        c = int(r["count"])
        s = r["sentiment"]
        totals[s] += c
        monthly[r["date"][:7]][s] += c
        per_video[r["video_id"]][s] += c
        try:
            wd = datetime.strptime(r["date"][:10], "%Y-%m-%d").weekday()
            weekday[wd][s] += c
        except ValueError:
            pass

    n = sum(totals.values())
    pct = {s: (totals[s] / n if n else 0.0) for s in SENTIMENTS}
    net_score = ((totals["positif"] - totals["negatif"]) / n * 100.0) if n else 0.0
    avg_per_video = (n / len(per_video)) if per_video else 0.0

    videos = []
    for vid, cnt in per_video.items():
        total = sum(cnt.values())
        pos, neu, neg = cnt.get("positif", 0), cnt.get("netral", 0), cnt.get("negatif", 0)
        v_net = ((pos - neg) / total * 100.0) if total else 0.0
        v_neg_pct = (neg / total * 100.0) if total else 0.0
        videos.append({
            "video_id": vid,
            "title": titles.get(vid, vid),
            "url": f"https://www.youtube.com/watch?v={vid}",
            "total": total,
            "positif": pos,
            "netral": neu,
            "negatif": neg,
            "net_score": round(v_net, 1),
            "neg_pct": round(v_neg_pct, 1),
        })
    videos.sort(key=lambda v: (-v["total"], -v["negatif"], v["video_id"]))

    months = sorted(monthly)
    day_names = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"]
    weekday_rows = [
        {
            "day": day_names[i],
            "day_idx": i,
            **{s: weekday[i].get(s, 0) for s in SENTIMENTS},
            "total": sum(weekday[i].get(s, 0) for s in SENTIMENTS),
        }
        for i in range(7)
    ]

    neg_videos = [v for v in videos if v["negatif"] > 0]
    top_neg_title = neg_videos[0]["title"] if neg_videos else None
    insights = [
        {"fokus": "Netral", "temuan": f"{totals['netral']}/{n} ({pct['netral']*100:.1f}%)" if n else "-",
         "langkah": "Netral sering berarti tidak ada kata kamus; baca sampel sebelum menyimpulkan."},
        {"fokus": "Negatif", "temuan": f"{totals['negatif']} komentar ({len(neg_videos)} video)",
         "langkah": f"Prioritaskan tinjauan manual pada \"{top_neg_title[:48]}...\"." if top_neg_title and len(top_neg_title) > 48
                    else (f"Prioritaskan tinjauan manual pada \"{top_neg_title}\"." if top_neg_title
                          else "Tidak ada komentar negatif terdeteksi pada filter ini.")},
        {"fokus": "Skor Bersih", "temuan": f"{net_score:+.1f} poin" if n else "-",
         "langkah": "Selisih proporsi positif dikurangi negatif; nilai positif menandakan dominasi sentimen baik."},
        {"fokus": "Cakupan", "temuan": f"{n} komentar, {len(per_video)} video",
         "langkah": "Sampel publik tingkat atas dari pipeline AWS (Lambda/EC2 + Amazon S3)."},
    ]
    return {
        "filters": {"video": video, "start": start, "end": end, "sentiment": sentiment_filter},
        "kpi": {
            "komentar": n,
            "total_batch": total_batch_comments,
            "video": len(per_video),
            "avg_per_video": round(avg_per_video, 1),
            "net_score": round(net_score, 1),
            **{f"pct_{s}": pct[s] for s in SENTIMENTS},
            **{f"n_{s}": totals[s] for s in SENTIMENTS},
        },
        "trend": [{"month": m, **{s: monthly[m].get(s, 0) for s in SENTIMENTS}} for m in months],
        "weekday": weekday_rows,
        "top_videos": videos[:10],
        "negative_videos": neg_videos,
        "all_videos": videos,
        "video_options": sorted(({"video_id": k, "title": v} for k, v in titles.items()),
                                key=lambda o: o["title"].lower()),
        "date_bounds": {"min": min((r["date"] for r in all_rows), default=None),
                        "max": max((r["date"] for r in all_rows), default=None)},
        "insights": insights,
        "batch": data.get("batch"),
        "audit": data.get("audit") or [],
    }


@app.get("/")
def index():
    return send_from_directory(HERE / "static", "index.html")


@app.get("/health")
def healthz():
    return {"status": "ok", "backend": BACKEND, "bucket": S3_BUCKET or None}


@app.get("/api/summary")
def api_summary():
    data = load_data(force=request.args.get("refresh") == "1")
    a = request.args
    s_filter = a.get("sentiment") or None
    if s_filter not in SENTIMENTS:
        s_filter = None
    return jsonify(summarize(data, a.get("video") or None, a.get("start") or None, a.get("end") or None, s_filter))


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8080")), debug=False)
