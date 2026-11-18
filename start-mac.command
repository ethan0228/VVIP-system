#!/bin/zsh
# 雙擊這個檔案即可啟動貴賓報到系統；關閉視窗即停止。
cd "$(dirname "$0")"
exec /usr/bin/python3 server.py
