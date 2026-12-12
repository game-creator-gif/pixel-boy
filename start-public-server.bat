@echo off
cd /d "%~dp0"
if not exist "work\cloudflared.exe" (
  mkdir work 2>nul
  echo Downloading Cloudflare Tunnel...
  powershell -NoProfile -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile 'work\cloudflared.exe'"
  if not exist "work\cloudflared.exe" (
    echo Cloudflare Tunnel download failed.
    pause
    exit /b 1
  )
)
curl --silent --fail http://127.0.0.1:3000/ >nul 2>nul
if errorlevel 1 powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%CD%' -WindowStyle Hidden"
timeout /t 2 /nobreak >nul
echo Keep this window open to keep the public site online.
"work\cloudflared.exe" tunnel --url http://127.0.0.1:3000
pause
