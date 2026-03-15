@echo off
title Muxro WhatsApp System
color 0A

echo ========================================
echo   Muxro WhatsApp System Launcher
echo ========================================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo ERROR: Node.js is not installed or not in PATH.
    echo Please install Node.js from https://nodejs.org/
    pause
    exit /b 1
)

echo Installing dependencies for WhatsApp Server...
pushd %~dp0
if not exist node_modules (
    call npm install
) else (
    echo   node_modules found, skipping install.
)
popd

echo Installing dependencies for Connector...
pushd %~dp0connector
if not exist node_modules (
    call npm install
) else (
    echo   node_modules found, skipping install.
)
popd

echo.
echo Starting WhatsApp Server (port 3000)...
start "WhatsApp Server" cmd /k "cd /d %~dp0 && node server.js"

echo Starting Connector Proxy (port 9200)...
timeout /t 3 /nobreak >nul
start "WhatsApp Connector" cmd /k "cd /d %~dp0connector && node server.js"

echo.
echo ========================================
echo   Both servers are starting!
echo   WhatsApp Server : http://localhost:3000
echo   Connector Proxy : http://localhost:9200
echo ========================================
echo.
echo You can close this window.
pause
