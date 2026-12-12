@echo off
cd /d "%~dp0"
python -c "import flask, numpy, yt_dlp" 2>nul || python -m pip install flask numpy yt-dlp
python app.py
pause
