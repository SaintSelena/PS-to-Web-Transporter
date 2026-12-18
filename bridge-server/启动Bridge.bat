@echo off
cd /d "%~dp0"
start "" /B /MIN node server.mjs
echo Bridge started on port 19001
timeout /t 2 >nul
