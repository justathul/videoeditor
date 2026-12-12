"""Clip Desk: turn permitted Kick streams into YouTube Shorts. Runs only on this computer."""
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

from flask import Flask, abort, jsonify, request, send_file

import engine
from engine import NOWIN, EngineError

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("CLIPDESK_DATA", ROOT / "data")).resolve()
VIDEOS, EXPORTS, WORK = DATA / "videos", DATA / "exports", DATA / "work"
for folder in (VIDEOS, EXPORTS, WORK):
    folder.mkdir(parents=True, exist_ok=True)
DB = DATA / "library.json"
PORT = int(os.environ.get("CLIPDESK_PORT", 5077))
MIN_FREE = 5 * 1024 ** 3

app = Flask(__name__)  # serves static/ at /static
lock = threading.RLock()
heavy = ThreadPoolExecutor(1)  # one analysis, caption job or render at a time
fetchers = ThreadPoolExecutor(3)
downloads = {}  # video id -> running download process
thumb_slots = threading.Semaphore(3)
stopping = set()  # video ids the user asked to stop

state = {"streamers": {}, "videos": {}, "clips": {}}
if DB.exists():
    state = json.loads(DB.read_text("utf-8"))
    for item in [*state["videos"].values(), *state["clips"].values()]:
        if item["status"] not in ("ready", "error", "new", "exported"):
            item.update(status="error", note="Interrupted when the tool closed.")


def save():
    with lock:
        tmp = DB.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), "utf-8")
        os.replace(tmp, DB)


def update(item, **kw):
    with lock:
        item.update(kw)
        save()


def get(kind, key):
    return state[kind].get(key) or abort(404)


def blocked(streamer):
    """Why this streamer's content can't be used right now, or None if it can."""
    if streamer["revoked"]:
        return f"{streamer['name']}'s permission is marked as withdrawn."
    if streamer["expires"] and streamer["expires"] < date.today().isoformat():
        return f"{streamer['name']}'s permission expired on {streamer['expires']}."
    return None


def require_permission(streamer):
    why = blocked(streamer)
    if why:
        raise EngineError(why)


def number(v, lo, hi, name):
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise EngineError(f"{name} must be a number.")
    if not lo <= v <= hi:
        raise EngineError(f"{name} must be between {lo:g} and {hi:g}.")
    return v


@app.errorhandler(EngineError)
def engine_error(e):
    return jsonify(error=str(e)), 400


@app.before_request
def local_only():
    # Stops other websites open in the browser from driving this tool
    hosts = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
    origin = request.headers.get("Origin")
    if request.host not in hosts or (origin and origin.split("://")[-1] not in hosts):
        abort(403)


@app.get("/")
def index():
    return send_file(ROOT / "static" / "index.html")


@app.get("/api/state")
def get_state():
    with lock:
        s = json.loads(json.dumps(state))
    for x in s["streamers"].values():
        x["blocked"] = blocked(x)
    return jsonify(**s, captions_ready=engine.captions_ready(),
                   free_gb=round(shutil.disk_usage(DATA).free / 1024 ** 3))


# ---------- streamers ----------

@app.post("/api/streamers")
def add_streamer():
    d = request.json
    slug = re.sub(r"^(https?://)?(www\.)?kick\.com/", "", (d.get("slug") or "").strip(), flags=re.I)
    slug = re.split(r"[/?#]", slug)[0].lower()
    if not re.fullmatch(r"[\w-]{1,60}", slug):
        raise EngineError("Enter the streamer's Kick name or channel link.")
    if not (d.get("proof") or "").strip():
        raise EngineError("Note where the approval is saved, for example: WhatsApp message, 12 Dec.")
    if not d.get("confirmed"):
        raise EngineError("Confirm that this streamer approved you posting their clips on YouTube.")
    if any(s["slug"] == slug for s in state["streamers"].values()):
        raise EngineError("That streamer is already in your list.")
    sid = uuid.uuid4().hex[:8]
    with lock:
        state["streamers"][sid] = {
            "id": sid, "slug": slug, "name": (d.get("name") or slug).strip(), "proof": d["proof"].strip(),
            "monetise": bool(d.get("monetise")), "expires": d.get("expires") or "",
            "added": date.today().isoformat(), "revoked": False, "cam": None}
        save()
    return jsonify(id=sid)


@app.post("/api/streamers/<sid>/revoke")
def revoke(sid):
    s = get("streamers", sid)
    update(s, revoked=not s["revoked"])
    return jsonify(ok=True)


# ---------- getting video ----------

def new_video(streamer, title, kind):
    vid = uuid.uuid4().hex[:8]
    v = {"id": vid, "streamer": streamer["id"], "title": title, "kind": kind, "status": "fetching",
         "note": "Starting", "path": "", "duration": 0, "audio": False, "added": time.time()}
    with lock:
        state["videos"][vid] = v
        save()
    return v


def guarded(item, fn, *args):
    try:
        fn(item, *args)
    except EngineError as e:
        update(item, status="error", note=str(e))
    except Exception as e:  # keep the worker alive and show what happened
        app.logger.exception("job failed")
        update(item, status="error", note=f"Unexpected problem: {e}")


def finish(v, path):
    """Make the file browser-playable, then queue the search for moments."""
    path = Path(path)
    if path.suffix.lower() not in (".mp4", ".m4v"):
        update(v, note="Preparing file")
        dst = VIDEOS / f"{v['id']}.mp4"
        engine.to_mp4(path, dst)
        if path.parent == VIDEOS:
            path.unlink()
        path = dst
    info = engine.probe(path)
    update(v, path=str(path), **info, status="analysing", note="Waiting to look for moments")
    heavy.submit(guarded, v, analyse, 12, 35)


def analyse(v, count, length):
    if not v["audio"]:
        update(v, status="ready", note="No sound, so moments can't be found. Add clips by time.")
        return
    update(v, note="Listening for reactions 0%")
    db = engine.loudness(v["path"], v["duration"], lambda p: v.update(note=f"Listening for reactions {p}%"))
    moments = engine.find_moments(db, count, length)
    with lock:
        # Searching again replaces untouched suggestions only
        mine = [c for c in state["clips"].values() if c["video"] == v["id"]]
        for c in mine:
            if c["status"] == "new" and not c["edited"]:
                del state["clips"][c["id"]]
        kept = [c for c in mine if c["id"] in state["clips"]]
        for m in moments:
            if not any(m["start"] < c["end"] and m["end"] > c["start"] for c in kept):
                make_clip(v, m["start"], min(m["end"], v["duration"]), m["score"])
        found = f"{len(moments)} moment{'s' * (len(moments) != 1)} found" if moments else "No big reactions found. Add clips by time."
        update(v, status="ready", note=found)


def make_clip(v, start, end, score=None):
    cid = uuid.uuid4().hex[:8]
    cam = state["streamers"][v["streamer"]]["cam"]
    state["clips"][cid] = {
        "id": cid, "video": v["id"], "start": round(start, 2), "end": round(end, 2), "score": score,
        "status": "new", "note": "", "edited": False, "layout": "cam" if cam else "blur", "focus": 0.5,
        "cam": cam, "hook": "", "hook_secs": 4, "captions": [], "voice": "", "voice_at": 0, "out": ""}
    return cid


def ytdlp(args):
    return subprocess.Popen([sys.executable, "-m", "yt_dlp", "--ignore-config", "--no-warnings", *args],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                            text=True, encoding="utf-8", errors="replace", creationflags=NOWIN)


def ytdlp_error(text):
    low = text.lower()
    if "not currently live" in low or "offline" in low:
        return "That channel is not live right now."
    if "403" in text:
        return "Kick refused the download. Ask the streamer for the video file and import that."
    errs = [line for line in text.splitlines() if line.startswith("ERROR")]
    return (errs[-1] if errs else text[-300:]) or "Kick did not return a video."


def low_disk():
    return shutil.disk_usage(DATA).free < MIN_FREE


def fetch_vod(v, url, height):
    if v["id"] in stopping:
        raise EngineError("Download cancelled.")
    out = VIDEOS / f"{v['id']}.mp4"
    p = ytdlp(["--newline", "--no-playlist", "--downloader", "m3u8:native", "-f",
               f"b[height<={height}]/bv*[height<={height}]+ba/b", "--remux-video", "mp4", "-o", str(out), "--", url])
    downloads[v["id"]] = p
    log, full = [], False
    for line in p.stdout:
        log = (log + [line])[-30:]
        m = re.search(r"\[download\]\s+([\d.]+)%", line)
        if m:
            v["note"] = f"Downloading {float(m[1]):.0f}%"
            if not full and low_disk():
                full = True
                p.terminate()
    code = p.wait()
    downloads.pop(v["id"], None)
    if v["id"] in stopping or full:
        for f in VIDEOS.glob(f"{v['id']}.*"):
            f.unlink()
        raise EngineError("Stopped: less than 5 GB of disk space left." if full else "Download cancelled.")
    if code or not out.exists():
        raise EngineError(ytdlp_error("".join(log)))
    finish(v, out)


def record_live(v, slug, height):
    p = ytdlp(["-g", "-f", f"b[height<={height}]/b", "--", f"https://kick.com/{slug}"])
    text = p.communicate()[0]
    urls = [line for line in text.splitlines() if line.startswith("https://")]
    if p.returncode or not urls:
        raise EngineError(ytdlp_error(text))
    out = VIDEOS / f"{v['id']}.mkv"  # mkv survives a crash or power cut
    rec = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-rw_timeout", "30000000", "-i", urls[0],
                            "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", str(out)],
                           stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=NOWIN)
    update(v, status="recording", note="Recording")
    began = time.time()
    while rec.poll() is None:
        time.sleep(1)
        mins, secs = divmod(int(time.time() - began), 60)
        v["note"] = f"Recording {mins // 60}:{mins % 60:02d}:{secs:02d}"
        if v["id"] in stopping or low_disk():
            try:
                rec.communicate(b"q", timeout=20)  # lets ffmpeg close the file properly
            except subprocess.TimeoutExpired:
                rec.kill()
                rec.wait()
            break
    if not out.exists() or out.stat().st_size < 10000:
        raise EngineError("Nothing was recorded. The stream may have ended.")
    finish(v, out)


@app.post("/api/videos")
def add_video():
    d = request.json
    s = get("streamers", d.get("streamer"))
    require_permission(s)
    kind = d.get("kind")
    height = 720 if str(d.get("height")) == "720" else 1080
    if kind != "file" and low_disk():
        raise EngineError("Less than 5 GB of disk space left. Free some space first.")
    if kind == "file":
        path = Path((d.get("path") or "").strip().strip('"'))
        if not path.is_file():
            raise EngineError("That file was not found.")
        v = new_video(s, path.stem, kind)
        fetchers.submit(guarded, v, finish, path)
    elif kind == "vod":
        m = re.fullmatch(r"https://(?:www\.)?kick\.com/([\w-]+)/(videos/[\da-f-]{36}|clips/clip_\w+)/?(?:[?#].*)?",
                         (d.get("url") or "").strip())
        if not m:
            raise EngineError("Paste the link of one Kick video, like https://kick.com/name/videos/...")
        if m[1].lower() != s["slug"]:
            raise EngineError(f"That link belongs to {m[1]}, but the approval selected is from {s['name']}.")
        v = new_video(s, f"{s['name']} {m[2].split('/')[0][:-1]}, {date.today():%d %b}", kind)
        fetchers.submit(guarded, v, fetch_vod, f"https://kick.com/{m[1]}/{m[2]}", height)
    elif kind == "live":
        if any(v["streamer"] == s["id"] and v["kind"] == "live" and v["status"] in ("fetching", "recording")
               for v in state["videos"].values()):
            raise EngineError(f"{s['name']} is already being recorded.")
        v = new_video(s, f"{s['name']} live, {date.today():%d %b}", kind)
        # Its own thread: recordings last hours and must not block downloads
        threading.Thread(target=guarded, args=(v, record_live, s["slug"], height), daemon=True).start()
    else:
        abort(400)
    return jsonify(id=v["id"])


@app.post("/api/videos/<vid>/stop")
def stop_video(vid):
    get("videos", vid)
    stopping.add(vid)
    if vid in downloads:
        downloads[vid].terminate()
    return jsonify(ok=True)


@app.post("/api/videos/<vid>/analyse")
def again(vid):
    v = get("videos", vid)
    if v["status"] not in ("ready", "error") or not v["path"]:
        raise EngineError("This video is not ready yet.")
    count = int(number(request.json.get("count", 12), 1, 50, "Number of clips"))
    length = number(request.json.get("length", 35), 8, 170, "Clip length")
    update(v, status="analysing", note="Waiting")
    heavy.submit(guarded, v, analyse, count, length)
    return jsonify(ok=True)


@app.delete("/api/videos/<vid>")
def delete_video(vid):
    v = get("videos", vid)
    clips = [c for c in state["clips"].values() if c["video"] == vid]
    if v["status"] not in ("ready", "error") or any(c["status"] in ("captioning", "rendering") for c in clips):
        raise EngineError("Wait for this video to finish, or stop it first.")
    # Only files this tool made. An imported file stays where it is, and exports are kept.
    for f in VIDEOS.glob(f"{vid}.*"):
        f.unlink()
    with lock:
        for c in clips:
            del state["clips"][c["id"]]
        del state["videos"][vid]
        save()
    return jsonify(ok=True)


@app.post("/api/pick")
def pick():
    code = ("import sys,tkinter as t;from tkinter import filedialog as f;r=t.Tk();r.withdraw();"
            "r.attributes('-topmost',1);sys.stdout.reconfigure(encoding='utf-8');"
            "print(f.askopenfilename(filetypes=[('Video','*.mp4 *.mkv *.mov *.ts *.flv *.webm *.m4v')]))")
    p = subprocess.run([sys.executable, "-c", code], capture_output=True, creationflags=NOWIN)
    return jsonify(path=p.stdout.decode("utf-8", "replace").strip())


@app.get("/media/<vid>")
def media(vid):
    v = get("videos", vid)
    if not v["path"] or not Path(v["path"]).exists():
        abort(404)
    return send_file(v["path"], mimetype="video/mp4", conditional=True)


@app.get("/thumb/<cid>")
def thumb(cid):
    c = get("clips", cid)
    v = get("videos", c["video"])
    pic = WORK / f"thumb_{cid}_{int(c['start'] * 10)}.jpg"
    with thumb_slots:
        if not pic.exists():
            for old in WORK.glob(f"thumb_{cid}_*.jpg"):
                old.unlink(missing_ok=True)
            at = c["start"] + (c["end"] - c["start"]) * 0.6
            engine.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{at:.2f}", "-i", v["path"], "-frames:v", "1",
                        "-vf", "scale=240:-2", str(pic)])
    return send_file(pic, max_age=3600)


# ---------- clips ----------

@app.post("/api/clips")
def add_clip():
    v = get("videos", request.json.get("video"))
    if v["duration"] < 3:
        raise EngineError("This video is not ready yet.")
    start = number(request.json.get("start"), 0, v["duration"] - 3, "Start time")
    with lock:
        cid = make_clip(v, start, min(v["duration"], start + 35))
        state["clips"][cid]["edited"] = True
        save()
    return jsonify(id=cid)


def idle_clip(cid):
    c = get("clips", cid)
    if c["status"] in ("captioning", "rendering"):
        raise EngineError("This clip is busy. Wait for it to finish.")
    return c


@app.post("/api/clips/<cid>")
def edit_clip(cid):
    c, d = idle_clip(cid), request.json
    v = state["videos"][c["video"]]
    start = number(d.get("start", c["start"]), 0, v["duration"], "Start")
    end = min(number(d.get("end", c["end"]), 0, v["duration"] + 1, "End"), v["duration"])
    if not 3 <= end - start <= 180:
        raise EngineError("A Short must be between 3 seconds and 3 minutes.")
    new = {"start": start, "end": end, "edited": True, "status": "new", "note": "",
           "hook": str(d.get("hook", c["hook"]))[:120],
           "focus": number(d.get("focus", c["focus"]), 0, 1, "Position"),
           "voice_at": number(d.get("voice_at", c["voice_at"]), 0, 180, "Commentary start"),
           "layout": d.get("layout", c["layout"])}
    if new["layout"] not in ("blur", "crop", "cam"):
        abort(400)
    if "captions" in d:
        new["captions"] = [{"start": number(x["start"], 0, 1e6, "Caption time"),
                            "end": number(x["end"], 0, 1e6, "Caption time"),
                            "text": str(x["text"])[:200]} for x in d["captions"]]
    if d.get("cam"):
        new["cam"] = [number(x, 0, 1, "Facecam box") for x in d["cam"]]
        if len(new["cam"]) != 4:
            abort(400)
        state["streamers"][v["streamer"]]["cam"] = new["cam"]  # this streamer's next clips start with it
    update(c, **new)
    return jsonify(ok=True)


@app.delete("/api/clips/<cid>")
def delete_clip(cid):
    idle_clip(cid)
    with lock:
        del state["clips"][cid]
        save()
    return jsonify(ok=True)


def caption_job(c, language):
    v = state["videos"][c["video"]]
    update(c, note="Writing captions")
    caps = engine.transcribe(v["path"], c["start"], c["end"], language)
    update(c, captions=caps, status="new", edited=True,
           note="Captions ready. Check the words." if caps else "No speech found.")


@app.post("/api/clips/<cid>/captions")
def captions(cid):
    c = idle_clip(cid)
    if not engine.captions_ready():
        raise EngineError("Auto captions are not installed yet. Run install-captions.bat, then restart the tool.")
    if not state["videos"][c["video"]]["audio"]:
        raise EngineError("This video has no sound.")
    lang = request.json.get("language") or None
    if lang and not re.fullmatch(r"[a-z]{2,3}", lang):
        abort(400)
    update(c, status="captioning", note="Waiting")
    heavy.submit(guarded, c, caption_job, lang)
    return jsonify(ok=True)


@app.post("/api/clips/<cid>/voice")
def voice(cid):
    c = idle_clip(cid)
    raw = request.get_data()
    if len(raw) > 60 * 1024 ** 2:
        raise EngineError("That recording is too large.")
    path = WORK / f"{cid}.webm"
    if raw:
        path.write_bytes(raw)
    update(c, voice=str(path) if raw else "", edited=True)
    return jsonify(ok=True)


@app.get("/voice/<cid>")
def get_voice(cid):
    c = get("clips", cid)
    return send_file(c["voice"], mimetype="audio/webm", conditional=True) if c["voice"] else abort(404)


def render_job(c):
    v = state["videos"][c["video"]]
    s = state["streamers"][v["streamer"]]
    require_permission(s)
    update(c, note="Making Short 0%")
    name = re.sub(r"[^\w-]+", "_", f"{s['slug']}_{c['hook'][:40]}").strip("_")
    out = EXPORTS / f"{name}_{c['id']}.mp4"
    engine.render(v["path"], v["audio"], dict(c), f"kick.com/{s['slug']}", str(WORK / c["id"]), str(out),
                  c["voice"] or None, lambda p: c.update(note=f"Making Short {p}%"))
    if c["out"] and c["out"] != str(out):
        Path(c["out"]).unlink(missing_ok=True)  # the same clip exported earlier under another hook
    update(c, status="exported", out=str(out), note="Short ready", made=time.time())


@app.post("/api/clips/<cid>/render")
def do_render(cid):
    c = idle_clip(cid)
    require_permission(state["streamers"][state["videos"][c["video"]]["streamer"]])
    update(c, status="rendering", note="Waiting")
    heavy.submit(guarded, c, render_job)
    return jsonify(ok=True)


@app.get("/export/<cid>")
def export(cid):
    c = get("clips", cid)
    if not c["out"] or not Path(c["out"]).exists():
        abort(404)
    return send_file(c["out"], mimetype="video/mp4", conditional=True)


@app.post("/api/open-exports")
def open_exports():
    os.startfile(EXPORTS)
    return jsonify(ok=True)


if __name__ == "__main__":
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"{tool} is missing. Install FFmpeg, then start again.")
    save()
    if "--no-browser" not in sys.argv:
        import webbrowser
        threading.Timer(1.2, webbrowser.open, [f"http://127.0.0.1:{PORT}"]).start()
    print(f"Clip Desk is running at http://127.0.0.1:{PORT}  (close this window to stop)")
    app.run("127.0.0.1", PORT, threaded=True)
