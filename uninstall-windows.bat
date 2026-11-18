@echo off
chcp 65001 >nul
setlocal
title 貴賓報到系統解除安裝

rem 貴賓報到系統：Windows 解除安裝檔
rem 停止背景伺服器並取消自動啟動。程式與 data 內的活動資料都會保留。

powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe'\" | Where-Object { $_.CommandLine -like '*server.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\vip-checkin.cmd"
if exist "%STARTUP%" (
  del "%STARTUP%"
  echo 已停止並取消自動啟動。
) else (
  echo 這台電腦沒有設定自動啟動；已停止執行中的伺服器（若有）。
)
echo 程式與活動資料（data 資料夾）都還在；要完全移除，直接刪除整個資料夾即可。
echo.
pause
