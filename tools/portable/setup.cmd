@echo off
setlocal
chcp 65001 >nul
title Pulse Monitor - Setup

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [!] Setup finished with error code %EXIT_CODE%.
  pause
  exit /b %EXIT_CODE%
)

echo %* | findstr /I /C:"-NoPause" /C:"-CheckOnly" >nul
if errorlevel 1 (
  echo.
  pause
)
exit /b 0
