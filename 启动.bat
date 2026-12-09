@echo off
setlocal
cd /d "%~dp0"
title Liquid Music

where node >nul 2>nul
if not errorlevel 1 goto use_node

where py >nul 2>nul
if not errorlevel 1 goto use_py

where python >nul 2>nul
if not errorlevel 1 goto use_python

where powershell >nul 2>nul
if not errorlevel 1 goto use_ps

echo.
echo  [!] Node.js or Python 3 is required.
echo      Install Node.js: https://nodejs.org  (recommended)
echo      Then double-click this file again.
echo.
pause
exit /b 1

:use_node
echo Starting Liquid Music with Node.js ...
node serve.mjs
goto done

:use_py
echo Starting Liquid Music with Python ...
start "" cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:5173/index.html"
py -3 -m http.server 5173 --bind 127.0.0.1
goto done

:use_python
echo Starting Liquid Music with Python ...
start "" cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:5173/index.html"
python -m http.server 5173 --bind 127.0.0.1
goto done

:use_ps
echo Starting Liquid Music with Windows PowerShell ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1" %*
goto done

:done
echo.
echo Server stopped.
pause
