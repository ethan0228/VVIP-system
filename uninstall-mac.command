#!/bin/zsh
# 貴賓報到系統：Mac 解除安裝檔
# 停止背景伺服器並取消自動啟動。程式與 data/ 內的活動資料都會保留。

LABEL="local.vip-checkin"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1
if [ -f "$PLIST" ]; then
  rm "$PLIST"
  echo "已停止並取消自動啟動。"
else
  echo "這台 Mac 沒有設定自動啟動。"
fi
echo "程式與活動資料（data 資料夾）都還在；要完全移除，直接刪除整個資料夾即可。"
