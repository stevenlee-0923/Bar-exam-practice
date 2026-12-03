# 司律第一試刷題系統：免費公開部署指南（Render + Upstash / Supabase）

本專案已改為**零相依套件（Zero-dependency）Node.js 架構**，支援免費、免信用卡公開部署：
- **後端安全保管 API Key**：前端不再暴露 `GEMINI_API_KEY`，改由 `server.js` 透過 `/api/ai-explain` 代理呼叫。
- **解析永久儲存**：AI 生成的法條與詳解會自動寫入雲端資料庫（Upstash 或 Supabase），日後訪客直接從資料庫秒讀，不重複消耗 API 額度，並支援隨時點擊「🔄 重新生成解析」。

---

## 步驟一：將專案上傳到 GitHub

在終端機進入本資料夾執行（`.gitignore` 已自動排除原始 PDF 資料夾 `第一試題目/`，只會上傳輕量的網頁與 `data/` 題庫）：

```bash
cd /Users/yulunlee/司律考試
git init
git add .
git commit -m "Initial commit: Bar exam practice web app"
git branch -M main
# 在 GitHub 建立一個新 Repository（公開或私有皆可），然後推送：
git remote add origin https://github.com/<你的帳號>/<專案名稱>.git
git push -u origin main
```

---

## 步驟二：建立免費雲端資料庫（二選一，皆免信用卡）

### 選項 A：Upstash Redis（最簡單，免建資料表，推薦！）
1. 前往 [https://upstash.com/](https://upstash.com/) 用 GitHub 帳號免費登入。
2. 點選 **Create Database** → 選免費方案（Free）→ 地區選離台灣最近的（如 `ap-northeast-1` 東京或 `ap-southeast-1` 新加坡）。
3. 建立完成後，在頁面下方找到 **REST API** 區塊，複製這兩個值備用：
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### 選項 B：Supabase PostgreSQL（偏好關聯式資料庫者）
1. 前往 [https://supabase.com/](https://supabase.com/) 用 GitHub 帳號免費登入並建立新專案。
2. 到左側 **SQL Editor** 執行以下建表語法：
   ```sql
   create table if not exists public.ai_explanations (
     key text primary key,
     record jsonb not null,
     updated_at timestamptz default now()
   );
   ```
3. 到 **Project Settings → API** 複製這兩個值備用：
   - `SUPABASE_URL`（Project URL）
   - `SUPABASE_SERVICE_ROLE_KEY`（service_role secret key）

---

## 步驟三：部署到 Render（免費、免信用卡）

1. 前往 [https://render.com/](https://render.com/) 用 GitHub 帳號登入。
2. 點選右上角 **New +** → **Web Service** → 連接剛才上傳的 GitHub 專案。
3. 確認以下設定（若選 **Blueprint** 會自動讀取 `render.yaml`）：
   - **Runtime**：`Node`
   - **Build Command**：留空（本專案零外部相依，建置只要幾秒）
   - **Start Command**：`node server.js`
   - **Instance Type**：選 **Free**
4. 在 **Environment Variables**（環境變數）新增：
   - `GEMINI_API_KEY` = 填入您的 Gemini API Key
   - **若用 Upstash**，新增：
     - `UPSTASH_REDIS_REST_URL` = 剛才複製的網址
     - `UPSTASH_REDIS_REST_TOKEN` = 剛才複製的 Token
   - **若用 Supabase**，改新增：
     - `SUPABASE_URL` = 您的 Project URL
     - `SUPABASE_SERVICE_ROLE_KEY` = 您的 service_role Key
5. 點擊 **Create Web Service**，約 1 分鐘後即可獲得公開的 `https://<專案名>.onrender.com` 網址！

---

## 驗證部署是否成功

開啟 `https://<你的網址>/healthz`，若看到：
- Upstash：`{"ok":true,"storageMode":"upstash"}`
- Supabase：`{"ok":true,"storageMode":"supabase"}`

即代表後端與永久資料庫已成功連線！開啟首頁後直接刷題並點選「✨ AI 生成解析」，所有訪客皆不需輸入金鑰即可使用，且生成過的題目會永久保存於雲端資料庫中。
