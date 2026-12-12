"""Local YouTube downloader: a small Flask site around yt-dlp.

Run:  python app.py   then open http://127.0.0.1:5000
Only download videos you own or have permission to save.
"""
import os
import re
import tempfile
import threading
import uuid

from flask import Flask, abort, jsonify, request, send_file, send_from_directory
import yt_dlp

BASE = os.path.dirname(os.path.abspath(__file__))
# Short path on purpose: Windows fails on paths longer than 260 characters.
DOWNLOADS = os.path.join(tempfile.gettempdir(), "ytdl")
os.makedirs(DOWNLOADS, exist_ok=True)

app = Flask(__name__, static_folder=os.path.join(BASE, "static"))
jobs = {}  # job_id -> dict(status, percent, speed, eta, file, error, title)
jobs_lock = threading.Lock()


def update(job_id, **kw):
    with jobs_lock:
        jobs[job_id].update(kw)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.post("/api/info")
def info():
    url = (request.json or {}).get("url", "").strip()
    if not url:
        return jsonify(error="Paste a video link first."), 400
    try:
        with yt_dlp.YoutubeDL({"quiet": True, "skip_download": True, "noplaylist": True}) as ydl:
            data = ydl.extract_info(url, download=False)
    except Exception as e:  # yt-dlp raises many error types
        return jsonify(error=clean_error(e)), 400

    heights = sorted(
        {f["height"] for f in data.get("formats", []) if f.get("height") and f.get("vcodec") != "none"},
        reverse=True,
    )
    return jsonify(
        title=data.get("title"),
        uploader=data.get("uploader"),
        duration=data.get("duration"),
        thumbnail=data.get("thumbnail"),
        heights=heights,
    )


@app.post("/api/download")
def download():
    body = request.json or {}
    url = body.get("url", "").strip()
    kind = body.get("kind", "video")
    height = int(body.get("height") or 0)
    if not url:
        return jsonify(error="Missing link."), 400

    job_id = uuid.uuid4().hex[:8]
    with jobs_lock:
        jobs[job_id] = dict(status="starting", percent=0, speed="", eta="", file=None, error=None, title="")
    threading.Thread(target=run_job, args=(job_id, url, kind, height), daemon=True).start()
    return jsonify(job=job_id)


def run_job(job_id, url, kind, height):
    job_dir = os.path.join(DOWNLOADS, job_id)
    os.makedirs(job_dir, exist_ok=True)

    def hook(d):
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            pct = (d.get("downloaded_bytes", 0) / total * 100) if total else 0
            update(job_id, status="downloading", percent=round(pct, 1),
                   speed=(d.get("_speed_str") or "").strip(), eta=(d.get("_eta_str") or "").strip())
        elif d["status"] == "finished":
            update(job_id, status="processing", percent=100)

    opts = {
        "quiet": True,
        "noplaylist": True,
        "outtmpl": os.path.join(job_dir, "%(id)s.%(ext)s"),
        "progress_hooks": [hook],
    }
    if kind == "audio":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "192"}]
    else:
        cap = f"[height<={height}]" if height else ""
        opts["format"] = f"bv*{cap}+ba/b{cap}"
        opts["merge_output_format"] = "mp4"

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            data = ydl.extract_info(url, download=True)
        files = [f for f in os.listdir(job_dir) if not f.endswith((".part", ".ytdl"))]
        if not files:
            raise RuntimeError("Download finished but no file was produced.")
        update(job_id, status="done", percent=100, file=os.path.join(job_dir, files[0]),
               title=data.get("title", ""))
    except Exception as e:
        update(job_id, status="error", error=clean_error(e))


@app.get("/api/progress/<job_id>")
def progress(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
        if not job:
            abort(404)
        return jsonify({k: v for k, v in job.items() if k != "file"} | {"ready": bool(job["file"])})


@app.get("/api/file/<job_id>")
def get_file(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
    if not job or not job.get("file"):
        abort(404)
    ext = os.path.splitext(job["file"])[1]
    name = re.sub(r'[\\/:*?"<>|\r\n]+', "", job.get("title") or "video").strip()[:120] or "video"
    return send_file(job["file"], as_attachment=True, download_name=name + ext)


def clean_error(e):
    msg = str(e)
    return msg.replace("ERROR: ", "").split("\n")[0][:300]


if __name__ == "__main__":
    # 127.0.0.1 keeps it on this computer only.
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
