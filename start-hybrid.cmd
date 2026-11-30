@echo off
rem Start Obelisk with the hybrid brain: local model first, Claude when needed (needs both).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -Provider hybrid %*
