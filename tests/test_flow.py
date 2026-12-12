"""End-to-end check on a generated 'stream' with known loud moments. Run: python tests/test_flow.py <empty work folder>"""
import os
import subprocess
import sys
import time
from pathlib import Path

work = Path(sys.argv[1]).resolve()
work.mkdir(parents=True, exist_ok=True)
os.environ["CLIPDESK_DATA"] = str(work / "data")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as desk  # noqa: E402
import engine  # noqa: E402

LOUD = (120, 300, 480)  # seconds where the fake streamer "shouts" for 5 seconds
src = work / "stream.mkv"
if not src.exists():
    gain = "+".join(f"between(t,{t},{t + 5})" for t in LOUD)
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=600",
                    "-f", "lavfi", "-i", f"anoisesrc=d=600:c=pink:a=0.5,volume='0.04+0.8*({gain})':eval=frame",
                    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", str(src)], check=True)
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=f=300:d=4", "-c:a", "libopus",
                    str(work / "voice.webm")], check=True)

http = desk.app.test_client()
BASE = f"http://127.0.0.1:{desk.PORT}"


def post(path, body=None, code=200, **kw):
    r = http.post("/api/" + path, json=body if body is not None else {}, base_url=BASE, **kw)
    assert r.status_code == code, (path, r.status_code, r.text)
    return r.json


def wait(kind, key, *want):
    for _ in range(600):
        x = desk.state[kind][key]
        if x["status"] in want:
            return x
        assert x["status"] != "error", x["note"]
        time.sleep(0.2)
    raise AssertionError("timed out")


# permission gate
post("streamers", {"slug": "tester", "proof": "x"}, 400)
sid = post("streamers", {"slug": "https://kick.com/Tester?x=1", "proof": "test note", "confirmed": True})["id"]
other = "https://kick.com/someoneelse/videos/01a0251f-ef48-702d-9289-d66922da0e84"
assert "belongs to" in post("videos", {"streamer": sid, "kind": "vod", "url": other}, 400)["error"]
post("streamers/%s/revoke" % sid)
post("videos", {"streamer": sid, "kind": "file", "path": str(src)}, 400)
post("streamers/%s/revoke" % sid)
assert http.post("/api/open-exports", base_url=BASE, headers={"Origin": "https://evil.example"}).status_code == 403

# detection
vid = post("videos", {"streamer": sid, "kind": "file", "path": str(src)})["id"]
v = wait("videos", vid, "ready")
clips = sorted((c for c in desk.state["clips"].values()), key=lambda c: c["start"])
assert len(clips) == 3, [(c["start"], c["end"]) for c in clips]
for c, t in zip(clips, LOUD):
    assert c["start"] < t and c["end"] > t + 5, (t, c["start"], c["end"])
print("moments:", [(c["start"], c["end"], c["score"]) for c in clips])

r = http.get("/thumb/" + clips[0]["id"], base_url=BASE)
assert r.status_code == 200 and r.data[:2] == b"\xff\xd8"

# every layout, with captions, Malayalam text, and a commentary track
jobs = [("blur", "He did NOT expect this {to} happen live"), ("crop", "ഇത് കണ്ടോ? വിശ്വസിക്കാൻ പറ്റില്ല"), ("cam", "Chat went crazy")]
for c, (layout, hook) in zip(clips, jobs):
    cid, s = c["id"], c["start"]
    caps = [{"start": s + 0.5, "end": s + 3, "text": "no way that happened"}, {"start": s + 3, "end": s + 6, "text": "ഇത് എന്താണ് സംഭവിച്ചത്" if layout == "crop" else "look at this"}]
    post("clips/" + cid, {"layout": layout, "hook": hook, "captions": caps, "cam": [0.02, 0.6, 0.25, 0.35] if layout == "cam" else None, "voice_at": 1})
    if layout == "blur":
        r = http.post(f"/api/clips/{cid}/voice", data=(work / "voice.webm").read_bytes(), base_url=BASE)
        assert r.status_code == 200
    began = time.time()
    post(f"clips/{cid}/render")
    done = wait("clips", cid, "exported")
    info = engine.probe(done["out"])
    assert (info["width"], info["height"]) == (1080, 1920) and info["audio"]
    assert abs(info["duration"] - (c["end"] - c["start"])) < 0.3, info
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", "2", "-i", done["out"], "-frames:v", "1", "-vf", "scale=400:-1", str(work / f"{layout}.png")], check=True)
    print(layout, f"{info['duration']:.1f}s clip made in {time.time() - began:.1f}s")

# no-audio video must not crash
quiet = work / "quiet.mp4"
subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:d=10", str(quiet)], check=True)
vid2 = post("videos", {"streamer": sid, "kind": "file", "path": str(quiet)})["id"]
wait("videos", vid2, "ready")
cid = post("clips", {"video": vid2, "start": 1})["id"]
post("clips/" + cid, {"layout": "blur", "cam": None})
post(f"clips/{cid}/render")
wait("clips", cid, "exported")
assert http.delete("/api/videos/" + vid2, json={}, base_url=BASE).status_code == 200
assert quiet.exists(), "imported files must never be deleted"
print("encoder:", engine.encoder()[1])
print("ALL PASSED")
sys.stdout.flush()
os._exit(0)
