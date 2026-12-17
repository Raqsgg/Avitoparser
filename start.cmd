@echo off
cd /d "%~dp0"
python avito_monitor.py %*
if errorlevel 1 pause
