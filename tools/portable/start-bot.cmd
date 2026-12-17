@echo off
setlocal
chcp 65001 >nul
title Pulse Monitor

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-bot.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  exit /b %EXIT_CODE%
)
exit /b 0
