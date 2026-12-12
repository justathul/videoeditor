"""Video work: probing, highlight detection, captions and vertical rendering."""
import json
import os
import re
import subprocess

import numpy as np

NOWIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)
RATE = 8000
STEP = 0.5  # seconds per loudness sample
W, H = 1080, 1920
CAM_H = 720  # height of the facecam strip in the "cam" layout


class EngineError(Exception):
    """A problem worth showing to the user as is."""


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, creationflags=NOWIN, stdin=subprocess.DEVNULL)
    if p.returncode:
        raise EngineError(p.stderr.decode("utf-8", "replace").strip()[-600:] or f"{cmd[0]} failed")
    return p.stdout


def probe(path):
    out = run(["ffprobe", "-v", "error", "-show_entries",
               "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", str(path)])
    d = json.loads(out)
    v = next((s for s in d["streams"] if s.get("codec_type") == "video" and s.get("width")), None)
    if not v:
        raise EngineError("That file has no video in it.")
    return {"duration": float(d["format"].get("duration") or 0), "width": v["width"], "height": v["height"],
            "codec": v["codec_name"], "audio": any(s.get("codec_type") == "audio" for s in d["streams"])}


def to_mp4(src, dst):
    """Repackage without re-encoding, so the browser can play and seek it."""
    run(["ffmpeg", "-y", "-v", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?",
         "-c", "copy", "-movflags", "+faststart", str(dst)])


# ---------- finding moments ----------

def loudness(path, duration=0, progress=None):
    """dB level every STEP seconds. Streams the audio, so long VODs stay cheap on memory."""
    n = int(RATE * STEP)
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", str(RATE),
                          "-f", "s16le", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL, creationflags=NOWIN)
    out = []
    while True:
        buf = p.stdout.read(n * 2)
        if len(buf) < n * 2:
            break
        a = np.frombuffer(buf, dtype=np.int16).astype(np.float32) / 32768
        out.append(20 * np.log10(max(float(np.sqrt(np.mean(a * a))), 1e-3)))
        if progress and duration and len(out) % 600 == 0:
            progress(min(99, int(100 * len(out) * STEP / duration)))
    if p.wait():
        raise EngineError("The audio in this video could not be read.")
    return np.array(out, dtype=np.float32)


def excitement(db):
    """How far each moment jumps above the stream's own recent normal."""
    n = len(db)
    half = int(60 / STEP)
    centres = np.arange(0, n, 10)
    base = np.array([np.median(db[max(0, c - half):c + half + 1]) for c in centres])
    base = np.interp(np.arange(n), centres, base)
    k = int(3 / STEP)
    smooth = np.convolve(np.pad(db, (k // 2, k - 1 - k // 2), mode="edge"), np.ones(k) / k, mode="valid")
    above = np.clip(smooth - base, 0, None)
    gap = int(4 / STEP)
    earlier = np.concatenate([np.full(gap, smooth[0]), smooth[:-gap]]) if n > gap else smooth
    return above + 0.5 * np.clip(smooth - earlier, 0, None)


def find_moments(db, count=12, length=35):
    """Pick the strongest, non-overlapping moments. Most of the clip is the build-up before the peak."""
    total = len(db) * STEP
    if total < 5:
        return []
    length = min(length, total)
    score = excitement(db)
    picks, free = [], score.copy()
    while len(picks) < count:
        i = int(np.argmax(free))
        if free[i] < 3:  # under 3 dB above normal is not a reaction
            break
        peak = i * STEP
        start = min(max(0, peak - length * 0.65), total - length)
        end = start + length
        # Nudge the edges to the quietest nearby point so words are less likely to be cut
        start, end = _quiet(db, start, total), _quiet(db, end, total)
        if all(end <= p["start"] or start >= p["end"] for p in picks):
            picks.append({"start": start, "end": end, "peak": peak, "raw": float(score[i])})
        pad = int(length * 0.5 / STEP)
        free[max(0, i - pad):i + pad + 1] = 0
    top = picks[0]["raw"] if picks else 1
    for p in picks:
        p["score"] = round(100 * p.pop("raw") / top)
    return picks


def _quiet(db, t, total, reach=2.0):
    if t <= 0 or t >= total:
        return float(min(max(t, 0), total))
    a = max(0, int((t - reach) / STEP))
    b = min(len(db), int((t + reach) / STEP) + 1)
    return float((a + int(np.argmin(db[a:b]))) * STEP)


# ---------- captions ----------

_model = None


def captions_ready():
    import importlib.util
    return importlib.util.find_spec("faster_whisper") is not None


def transcribe(path, start, end, language=None, size="small"):
    """Caption chunks with times on the source video's clock."""
    global _model
    from faster_whisper import WhisperModel
    raw = run(["ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(path),
               "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"])
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768
    if _model is None:
        _model = WhisperModel(size, device="cpu", compute_type="int8")
    segs, _ = _model.transcribe(audio, language=language or None, word_timestamps=True, vad_filter=True)
    words = [{"s": start + w.start, "e": start + w.end, "t": w.word.strip()} for s in segs for w in (s.words or [])]
    return chunk_words([w for w in words if w["t"]])


def chunk_words(words, most=4):
    chunks, cur = [], []
    for w in words:
        if cur and (len(cur) >= most or w["s"] - cur[-1]["e"] > 0.6 or cur[-1]["t"][-1] in ".!?।"):
            chunks.append(cur)
            cur = []
        cur.append(w)
    if cur:
        chunks.append(cur)
    return [{"start": round(float(c[0]["s"]), 2), "end": round(float(max(c[-1]["e"], c[0]["s"] + 0.3)), 2),
             "text": " ".join(w["t"] for w in c)} for c in chunks]


def _ts(t):
    cs = max(0, round(t * 100))
    return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"


def _clean(s):
    return s.replace("\\", "/").replace("{", "(").replace("}", ")").replace("\r", "").replace("\n", " ").strip()


def _font(text):
    # Arial Black has no Indian scripts; Nirmala UI covers them
    return "Nirmala UI" if re.search(r"[ऀ-෿]", text) else "Arial Black"


def build_ass(clip, credit):
    dur = clip["end"] - clip["start"]
    cap_font = _font("".join(c["text"] for c in clip.get("captions", [])))
    hook_font = _font(clip.get("hook", ""))
    hook_y = CAM_H + 40 if clip["layout"] == "cam" else 230
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,{cap_font},78,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,7,2,2,90,90,560,1
Style: Hook,{hook_font},64,&H00111111,&H00111111,&H00FFFFFF,&H00FFFFFF,-1,0,0,0,100,100,0,0,3,18,0,8,110,110,{hook_y},1
Style: Credit,Arial,36,&H00FFFFFF,&H00FFFFFF,&H90000000,&H90000000,-1,0,0,0,100,100,0,0,1,3,0,8,60,60,130,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    ev = []

    def add(layer, a, b, style, text):
        a, b = max(0, a), min(dur, b)
        if b - a > 0.02:
            ev.append(f"Dialogue: {layer},{_ts(a)},{_ts(b)},{style},,0,0,0,,{text}")

    if credit:
        add(0, 0, dur, "Credit", _clean(credit))
    if clip.get("hook", "").strip():
        add(2, 0, clip.get("hook_secs", 4), "Hook", _clean(clip["hook"]))
    for c in clip.get("captions", []):
        words = _clean(c["text"]).split()
        a, b = c["start"] - clip["start"], c["end"] - clip["start"]
        total = sum(len(w) + 1 for w in words)
        t = a
        for i, w in enumerate(words):  # highlight each word in turn
            nxt = t + (b - a) * (len(w) + 1) / total
            add(1, t, nxt, "Cap", " ".join(
                r"{\1c&H37E6FF&}" + x + r"{\1c&HFFFFFF&}" if j == i else x for j, x in enumerate(words)))
            t = nxt
    return head + "\n".join(ev) + "\n"


# ---------- rendering ----------

def video_filter(layout, focus=0.5, cam=None):
    f = min(max(float(focus), 0), 1)

    def fill(w, h, fx=0.5):
        return (f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,"
                f"crop={w}:{h}:(iw-{w})*{fx:.4f}:(ih-{h})/2")

    if layout == "cam":
        if not cam:
            raise EngineError("Draw a box around the facecam first.")
        x, y, w, h = (min(max(float(v), 0), 1) for v in cam)
        w, h = min(w, 1 - x), min(h, 1 - y)
        if w < 0.03 or h < 0.03:
            raise EngineError("The facecam box is too small. Draw it again.")
        g = (f"[0:v]split[a][b];[a]crop=iw*{w:.4f}:ih*{h:.4f}:iw*{x:.4f}:ih*{y:.4f},{fill(W, CAM_H)},setsar=1[c];"
             f"[b]{fill(W, H - CAM_H, f)},setsar=1[d];[c][d]vstack")
    elif layout == "blur":
        g = (f"[0:v]split[a][b];[a]{fill(W // 4, H // 4)},gblur=sigma=12,scale={W}:{H},eq=brightness=-0.12,setsar=1[c];"
             f"[b]scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[d];"
             f"[c][d]overlay=(W-w)/2:(H-h)/2")
    else:
        g = f"[0:v]{fill(W, H, f)},setsar=1"
    return g + ",ass=subs.ass,format=yuv420p[v]"


_enc = None


def encoder():
    global _enc
    if _enc is None:
        try:
            run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=640x360:d=0.2", "-c:v", "h264_nvenc",
                 "-f", "null", "-"])
            _enc = ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "20", "-b:v", "0",
                    "-maxrate", "20M", "-bufsize", "40M"]
        except EngineError:
            _enc = ["-c:v", "libx264", "-preset", "fast", "-crf", "19"]
    return _enc


def render(src, has_audio, clip, credit, workdir, out, voice=None, progress=None):
    dur = clip["end"] - clip["start"]
    os.makedirs(workdir, exist_ok=True)
    with open(os.path.join(workdir, "subs.ass"), "w", encoding="utf-8") as fh:
        fh.write(build_ass(clip, credit))
    out = os.path.abspath(out)
    cmd = ["ffmpeg", "-y", "-v", "error", "-progress", "pipe:1",
           "-ss", f"{clip['start']:.3f}", "-t", f"{dur:.3f}", "-i", os.path.abspath(src)]
    graph = video_filter(clip["layout"], clip.get("focus", 0.5), clip.get("cam"))
    fmt = "aformat=sample_rates=48000:channel_layouts=stereo"
    graph += f";[0:a:0]{fmt}[s]" if has_audio else f";anullsrc=r=48000:cl=stereo,atrim=duration={dur:.3f}[s]"
    if voice:
        cmd += ["-i", os.path.abspath(voice)]
        ms = int(max(0, float(clip.get("voice_at", 0))) * 1000)
        # The stream drops in volume whenever the commentary is speaking
        graph += (f";[1:a:0]loudnorm=I=-15:TP=-1.5,{fmt},adelay={ms}:all=1,apad,atrim=duration={dur:.3f},asplit[v1][v2]"
                  ";[s][v1]sidechaincompress=threshold=0.03:ratio=10:attack=20:release=400[duck]"
                  ";[duck][v2]amix=inputs=2:duration=first:normalize=0[mix]")
    else:
        graph += ";[s]anull[mix]"
    graph += ";[mix]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]"
    tmp = out + ".part.mp4"
    cmd += ["-filter_complex", graph, "-map", "[v]", "-map", "[a]", "-fpsmax", "60", *encoder(),
            "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", f"{dur:.3f}", tmp]
    errlog = os.path.join(workdir, "render.log")
    with open(errlog, "wb") as err:
        p = subprocess.Popen(cmd, cwd=workdir, stdout=subprocess.PIPE, stderr=err, stdin=subprocess.DEVNULL,
                             creationflags=NOWIN, text=True)
        for line in p.stdout:
            m = re.match(r"out_time_us=(\d+)", line)
            if m and progress:
                progress(min(99, int(int(m[1]) / 1e4 / dur)))
        code = p.wait()
    if code:
        with open(errlog, encoding="utf-8", errors="replace") as fh:
            raise EngineError(fh.read().strip()[-600:] or "Rendering failed.")
    os.replace(tmp, out)
