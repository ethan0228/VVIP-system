#!/bin/zsh
# 打包貴賓報到系統，產生可在 Windows 與 Mac 正確解壓縮的 zip（不含活動資料與紀錄檔）。
# 產出：dist/VVIP-system.zip
cd "$(dirname "$0")" || exit 1
mkdir -p dist
/usr/bin/python3 -I - "$(pwd)" <<'PYEOF'
import os, sys, zipfile
root = sys.argv[1]
files = ["index.html", "style.css", "app.js", "config.js", "server.py", "README.md",
         "start-mac.command", "install-mac.command", "uninstall-mac.command",
         "install-windows.bat", "uninstall-windows.bat"]
out = os.path.join(root, "dist", "VVIP-system.zip")
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for name in files:
        path = os.path.join(root, name)
        info = zipfile.ZipInfo.from_file(path, "VVIP-system/" + name)  # 保留 .command 的執行權限
        info.compress_type = zipfile.ZIP_DEFLATED
        with open(path, "rb") as f:
            z.writestr(info, f.read())
print("已產生：" + out)
PYEOF
open -R dist/VVIP-system.zip 2>/dev/null
exit 0
