@echo off
cd /d "%~dp0"
echo This installs faster-whisper. The first caption also downloads a speech model of about 500 MB.
python -m pip install faster-whisper
pause
