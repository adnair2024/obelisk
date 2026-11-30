@echo off
rem Double-click to start Obelisk with OBELISK_PROVIDER from .env (default mock). Or use start-mock, start-claude, start-local, start-hybrid.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
