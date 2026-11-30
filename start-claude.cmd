@echo off
rem Start Obelisk with the claude brain: Claude brain on your subscription login (needs the claude CLI).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -Provider claude %*
