@echo off
setlocal
cd /d "%~dp0"

if not defined BRIDGE_DATA_DIR set "BRIDGE_DATA_DIR=%LOCALAPPDATA%\PS-to-Web\shared-data"

if exist "C:\Program Files\Adobe\Adobe Creative Cloud Experience\libs\node.exe" (
  "C:\Program Files\Adobe\Adobe Creative Cloud Experience\libs\node.exe" server.mjs
  goto :eof
)

if exist "C:\Program Files\nodejs\node.exe" (
  "C:\Program Files\nodejs\node.exe" server.mjs
  goto :eof
)

if exist "C:\Program Files (x86)\nodejs\node.exe" (
  "C:\Program Files (x86)\nodejs\node.exe" server.mjs
  goto :eof
)

node server.mjs
