# 貴賓報到管理系統

純網頁（HTML／CSS／JavaScript），不需安裝或建置。報到處平板登記貴賓到場，校長平板即時顯示待介紹名單並依權重排序。

## 檔案

| 檔案 | 用途 |
|---|---|
| `index.html`、`style.css`、`app.js` | 整個系統 |
| `config.js` | Firebase 設定（唯一需要修改的檔案） |

## 三種模式

- **校內網路模式**（建議）：在一台 Mac 或 Windows 電腦上執行 `server.py`，同一個網路內的平板用內部網址連線、即時同步，資料存在該電腦的 `data/` 資料夾，不需網際網路帳號。
- **Firebase 模式**（`config.js` 填入設定）：資料放雲端，平板有網路即可，不需要 Mac 開著。
- **示範模式**：以上兩者都沒有時，資料只存在瀏覽器，僅供單機試用。

## 校內網路模式

### 安裝

**複製到別台電腦**：請執行 `package.command` 產生 `dist/VVIP-system.zip`，傳這個 zip 過去。不要用 Finder 的「壓縮」：它不標示檔名編碼，Windows 解壓縮時中文檔名會變亂碼或直接消失，還會多出 `__MACOSX` 資料夾。這個 zip 不含 `data/` 活動資料，要帶資料請另外複製該資料夾。

把整個資料夾複製到要當主機的電腦，執行對應的安裝檔。安裝檔會設定「登入後自動在背景啟動」、立即啟動，並顯示平板要連的網址。資料夾搬移後再執行一次即可。

| | Mac | Windows |
|---|---|---|
| 安裝 | `install-mac.command` | `install-windows.bat` |
| 解除安裝 | `uninstall-mac.command` | `uninstall-windows.bat` |
| 事前需求 | 無（缺少命令列開發者工具時會引導安裝） | 需先安裝 Python 3（安裝檔會開啟下載頁；安裝時勾選 Add python.exe to PATH） |
| 第一次執行 | 從別台傳來的檔案要按右鍵 →「打開」 | 若出現 SmartScreen，按「其他資訊 → 仍要執行」 |
| 防火牆詢問 | 選「允許」 | 勾選「私人網路」並按「允許存取」 |
| 自動啟動設定位置 | `~/Library/LaunchAgents/local.vip-checkin.plist` | 「啟動」資料夾內的 `vip-checkin.cmd` |

Mac 請勿把資料夾放在「文件」「桌面」「下載」內，macOS 會阻擋背景程式讀取。

解除安裝只會停止伺服器並取消自動啟動，程式與 `data/` 內的活動資料都會保留。

### 不安裝、手動啟動

- Mac：雙擊 `start-mac.command`，關閉視窗即停止。
- Windows：在資料夾內執行 `python server.py`。

已安裝自動啟動時不需要手動啟動（會顯示埠號已被占用）。

### 使用

在主機的瀏覽器用安裝檔顯示的「平板請開」網址開啟，建立活動後到「設定」頁，讓平板掃 QR code。平板必須和主機連到同一個網路；活動期間主機不可睡眠。

注意事項：

- IP 網址在主機重新連上網路後可能改變，改變後再看一次 `python3 server.py --info` 或重新執行安裝檔。Mac 主機也可用不會變的 `.local` 網址。
- 內部網址不是 https，瀏覽器不提供「保持螢幕不休眠」功能，請把校長平板的自動鎖定設為「永不」。
- 設定頁的 QR code 元件取自網路，Mac 無法上網時不會顯示，改用手動輸入網址即可。
- 備份：複製 `data/` 資料夾。每個活動一個 JSON 檔。

## 設定 Firebase（免費 Spark 方案，不需信用卡）

1. 用 Google 帳號登入 <https://console.firebase.google.com>，建立專案（Google Analytics 可關閉）。
2. 左側「建構 → Realtime Database」→ 建立資料庫，位置選 `asia-southeast1`（新加坡），先選鎖定模式。
3. 在「規則」分頁貼上以下內容並發布：

   ```json
   {
     "rules": {
       "events": {
         "$eventId": { ".read": true, ".write": true }
       }
     }
   }
   ```

   這份規則不允許列出所有活動，只有拿到活動連結（內含隨機代碼）的人才能讀寫該活動。連結等同鑰匙，請只給工作人員。
4. 「專案設定 → 一般 → 你的應用程式」新增「網頁」應用程式，把顯示的 `firebaseConfig` 內容貼到 `config.js`，確認其中有 `databaseURL`。

## 免費放上網路

任選一種，把這個資料夾的檔案放上去即可：

- **GitHub Pages**：建立 repository 上傳檔案，Settings → Pages 選擇分支。
- **Firebase Hosting**：同一個 Firebase 專案即可使用。
- **Netlify Drop**：把資料夾拖進 <https://app.netlify.com/drop>。

## 使用流程

1. 首頁建立活動 → 進入「設定」。
2. 調整類別權重（數字越大越先介紹），從 Excel 複製貼上名單匯入。
3. 用平板掃「報到處」與「校長」的 QR code。
4. 活動前在「設定」最下方清除測試時的報到紀錄。

### 匯入格式

欄位順序：姓名、職稱、單位、類別、權重（可省略）、備註（可省略）。有標題列時會依標題自動對應。名單中出現的新類別會自動建立，權重預設 50。姓名與單位都相同的視為重複，不會重複匯入。

## 本機試用

```bash
python3 -m http.server 5173
```

再開啟 <http://localhost:5173>。
