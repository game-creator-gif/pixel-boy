@echo off
cd /d "%~dp0"
if not exist "work\cloudflared.exe" (
  echo Cloudflare Tunnel is missing. See README.md for installation details.
  pause
  exit /b 1
)
powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%CD%' -WindowStyle Hidden"
timeout /t 2 /nobreak >nul
echo Keep this window open to keep the public site online.
"work\cloudflared.exe" tunnel --url http://127.0.0.1:3000
pause
