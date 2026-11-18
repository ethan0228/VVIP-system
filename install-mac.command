#!/bin/zsh
# 貴賓報到系統：Mac 安裝檔
# 雙擊執行。會依這個資料夾目前的位置設定「登入後自動啟動」，並立即啟動。
# 資料夾搬移後，再執行一次即可。

cd "$(dirname "$0")" || exit 1
DIR="$(pwd)"
LABEL="local.vip-checkin"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PY="/usr/bin/python3"
PORT=8080

echo "貴賓報到系統安裝"
echo "安裝位置：$DIR"
echo

if ! "$PY" -c 'import sys' >/dev/null 2>&1; then
  echo "這台 Mac 還沒有安裝「命令列開發者工具」（內含 Python）。"
  echo "接下來會跳出安裝視窗，請按「安裝」，完成後再執行一次本安裝檔。"
  xcode-select --install >/dev/null 2>&1
  exit 1
fi

case "$DIR" in
  "$HOME/Documents"*|"$HOME/Desktop"*|"$HOME/Downloads"*)
    echo "這個資料夾位於「文件」「桌面」或「下載」內，macOS 會阻擋背景程式讀取這些位置。"
    echo "請把整個資料夾搬到個人資料夾（例如 $HOME/VVIP-system）後，再執行一次。"
    exit 1 ;;
esac

mkdir -p "$HOME/Library/LaunchAgents"
"$PY" - "$DIR" "$PLIST" "$LABEL" "$PY" "$PORT" <<'PYEOF' || { echo "無法寫入設定檔。"; exit 1; }
import os, plistlib, sys
folder, plist, label, py, port = sys.argv[1:6]
log = os.path.join(folder, "server.log")
with open(plist, "wb") as f:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [py, "-u", os.path.join(folder, "server.py"), port],
        "WorkingDirectory": folder,
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 30,
        "StandardOutPath": log,
        "StandardErrorPath": log,
    }, f)
PYEOF

# 先停掉舊的（若有），再以新設定啟動
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1
ok=""
for i in 1 2 3 4 5; do
  sleep 1
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1; then ok=1; break; fi
done
if [ -z "$ok" ]; then
  echo "無法啟用自動啟動。請重新登入這台 Mac 後再試一次。"
  exit 1
fi

up=""
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -s -m 2 "http://localhost:$PORT/api/ping" 2>/dev/null | grep -q '"ok"'; then up=1; break; fi
  sleep 1
done
if [ -z "$up" ]; then
  echo "已設定自動啟動，但伺服器沒有回應。"
  echo "可能是埠號 $PORT 被其他程式占用，詳情請看：$DIR/server.log"
  exit 1
fi

echo "安裝完成。之後登入這台 Mac 就會自動在背景啟動。"
echo
"$PY" server.py --info
echo
echo "提醒："
echo "  ・平板要和這台 Mac 連到同一個網路。"
echo "  ・macOS 若詢問是否允許 Python 接受連入連線，請選「允許」。"
echo "  ・要移除，請執行「uninstall-mac.command」。"
[ -z "$VIP_NO_OPEN" ] && open "http://localhost:$PORT"
exit 0
