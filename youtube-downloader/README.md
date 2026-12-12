# Video Downloader

A small local website for saving YouTube videos as MP4 or audio as MP3, using yt-dlp.

## Run

1. One-time setup: `python -m pip install --user yt-dlp flask` (ffmpeg must also be installed)
2. Start it: `python app.py`
3. Open http://127.0.0.1:5000, paste a link, click **Fetch**, choose a quality, then click **Download**.

The server only listens on this computer. Files are prepared in your temp folder (`%TEMP%\ytdl`), then your browser downloads them.

If YouTube starts failing, update yt-dlp: `python -m pip install --user -U yt-dlp`

Only download videos you own or have permission to save.
