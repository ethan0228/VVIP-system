@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 貴賓報到系統安裝

rem 貴賓報到系統：Windows 安裝檔
rem 雙擊執行。會設定「登入後自動啟動」並立即在背景啟動。
rem 資料夾搬移後，再執行一次即可。

echo 貴賓報到系統安裝
echo 安裝位置：%~dp0
echo.

rem ---- 尋找 Python（略過 Microsoft Store 的空殼 python.exe）----
set "PY="
py -3 -c "import sys" >nul 2>&1 && set "PY=py -3"
if not defined PY python -c "import sys" >nul 2>&1 && set "PY=python"
if not defined PY goto :nopython

set "PYW="
for /f "usebackq delims=" %%i in (`%PY% -c "import sys,os;print(os.path.join(os.path.dirname(sys.executable),'pythonw.exe'))"`) do set "PYW=%%i"
if not exist "%PYW%" goto :nopython

rem ---- 停掉舊的（若有）----
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe'\" | Where-Object { $_.CommandLine -like '*server.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

rem ---- 登入後自動啟動：在「啟動」資料夾放一個啟動檔 ----
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\vip-checkin.cmd"
>  "%STARTUP%" echo @echo off
>> "%STARTUP%" echo chcp 65001 ^>nul
>> "%STARTUP%" echo start "" /D "%~dp0." "%PYW%" "%~dp0server.py" 8080
if not exist "%STARTUP%" (
  echo 無法寫入「啟動」資料夾，自動啟動沒有設定成功。
  goto :end
)

rem ---- 立即啟動 ----
start "" /D "%~dp0." "%PYW%" "%~dp0server.py" 8080
timeout /t 3 /nobreak >nul
%PY% -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/api/ping',timeout=5)" >nul 2>&1
if errorlevel 1 (
  echo 已設定自動啟動，但伺服器沒有回應。
  echo 可能是埠號 8080 被其他程式占用。
  goto :end
)

echo 安裝完成。之後登入這台電腦就會自動在背景啟動。
echo.
%PY% server.py --info
echo.
echo 提醒：
echo   ・平板要和這台電腦連到同一個網路，建議用上面的 IP 網址。
echo   ・Windows 防火牆若詢問是否允許 Python 存取網路，請勾選「私人網路」並按「允許存取」。
echo   ・要移除，請執行「uninstall-windows.bat」。
start "" "http://localhost:8080"
goto :end

:nopython
echo 這台電腦還沒有安裝 Python。
echo.
echo 請依下列步驟安裝後，再執行一次本安裝檔：
echo   1. 接下來會開啟 Python 官方下載頁，下載 Windows 安裝程式。
echo   2. 安裝畫面最下方請勾選「Add python.exe to PATH」，再按 Install Now。
start "" "https://www.python.org/downloads/windows/"

:end
echo.
pause
