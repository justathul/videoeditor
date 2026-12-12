# Clip Desk

Turn Kick streams into YouTube Shorts, with the streamer's permission. Clip Desk finds the loud reactions in a stream, lets you edit each one with a live vertical preview, and saves a finished 1080×1920 video.

There are two versions. Both are free and need no account.

- **[Web editor](https://justathul.github.io/videoeditor/)**: nothing to install. Open a video file or paste a Kick clip link in Chrome or Edge and make Shorts in the browser. The video is never uploaded.
- **Windows version**: also downloads full Kick videos and records live streams. See [Install](#install).

![The Clip Desk editor](docs/screenshot.png)

## What it does

- **Keeps track of permission.** Each streamer needs a note of where their approval is saved. Videos from anyone else are refused, and so are streamers whose approval ended or was withdrawn.
- **Gets the video.** Paste a Kick link, record a stream while it is live, or choose a file.
- **Finds moments.** It looks for places where the sound jumps above the stream's normal level.
- **Edits for Shorts.** Trim, hook text, three layouts (including facecam on top), word-by-word captions and your own recorded commentary.
- **Credits the streamer.** Their Kick link is shown on every Short and in the suggested description.

Uploading is done by you in YouTube Studio.

## Install

For the Windows version you need Windows, [Python 3.10 or newer](https://www.python.org/downloads/) and [FFmpeg](https://ffmpeg.org/download.html).

```powershell
winget install Gyan.FFmpeg
pip install -r requirements.txt
```

Then double-click `start.bat`. Clip Desk opens at http://127.0.0.1:5077.

**Automatic captions (optional):** run `install-captions.bat`. The first use downloads a speech model of about 500 MB, which then runs on your PC.

An NVIDIA graphics card is used for faster exports when there is one.

## Web editor

The files are in `docs` and are published to GitHub Pages on every push. It uses [Mediabunny](https://mediabunny.dev) (MPL-2.0, included in `docs/vendor`) to read and write video. Automatic captions load [Transformers.js](https://github.com/huggingface/transformers.js) and a Whisper model from the internet on first use, and then run on your computer.

`docs/style.css` is a copy of `static/style.css`. Change both together.

Kick lets other websites read clips but not full stream videos. For a full video link, the website opens the Windows version with the link filled in.

## Good to know

- Moments are found by sound alone. Quiet funny moments are missed, and loud game audio can be picked by mistake. Watch every clip before posting.
- Permission from a streamer does not guarantee YouTube will pay you. Its [reused content rule](https://support.google.com/youtube/answer/1311392) applies even with permission, so add your own commentary or real editing.
- A streamer cannot give you rights to music playing on their stream.
- Your approvals, videos and finished Shorts stay in the `data` folder, which is never uploaded to GitHub.
- The Windows version only accepts connections from your own computer. It is not built to run as a public website.

## Test

```powershell
python tests/test_flow.py test-output
```

This makes a fake stream with three loud moments, then checks detection, every layout and the permission rules. Delete `test-output` afterwards.
