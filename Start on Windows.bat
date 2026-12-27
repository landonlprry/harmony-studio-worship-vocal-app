@echo off
rem Double-click to run Harmony Studio. The first run downloads what it needs; later runs start quickly.
cd /d "%~dp0backend"
set "PATH=%USERPROFILE%\.local\bin;%PATH%"
where uv >nul 2>nul
if errorlevel 1 (
  echo Getting the installer...
  powershell -ExecutionPolicy Bypass -c "irm https://astral.sh/uv/install.ps1 | iex" || goto failed
)
if exist .venv\ready goto run
echo Setting up. This takes a few minutes the first time...
uv venv --clear --python 3.11 .venv || goto failed
uv pip install --python .venv -r requirements.txt || goto failed
uv pip install --python .venv --no-deps basic-pitch==0.4.0 || goto failed
echo ok> .venv\ready
:run
echo.
echo Harmony Studio is starting at http://localhost:8000
echo Keep this window open while you use it. Close it to stop.
start "" /min powershell -c "for($i=0;$i -lt 90;$i++){try{irm http://localhost:8000/api/health|Out-Null;break}catch{sleep 1}}; start http://localhost:8000"
.venv\Scripts\python -m uvicorn app.main:app --port 8000
:failed
echo.
echo Setup stopped. Copy the messages above and send them to Claude.
pause
