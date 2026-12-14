@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Hongguo Search

where node >nul 2>nul
if errorlevel 1 goto :nonode

node --no-warnings server.js --open %*
pause
exit /b 0

:nonode
echo [!] Node.js not found. Please install Node.js 22.13+ (24 LTS recommended): https://nodejs.org
pause
exit /b 1
