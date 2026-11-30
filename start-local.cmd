@echo off
rem Start Obelisk with the local brain: local model only, e.g. Ollama (needs a running model server).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" -Provider local %*
