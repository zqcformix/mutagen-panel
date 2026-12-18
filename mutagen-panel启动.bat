@echo off
chcp 65001 >nul
title Mutagen 同步面板
cd /d "%~dp0"
if /i "%~1"=="--create-desktop-shortcut" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\create-desktop-shortcut.ps1"
  exit /b
)
where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\tray.ps1" -Launch
if errorlevel 1 (
  echo 无法启动 Mutagen 托盘，请检查 Windows PowerShell。
  pause
  exit /b 1
)
exit /b 0
