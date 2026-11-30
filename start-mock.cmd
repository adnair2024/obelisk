@echo off
rem Start Obelisk with the mock brain: placeholder brain: no login, no network, spends nothing.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -Provider mock %*
