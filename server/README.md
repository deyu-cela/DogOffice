# 帕特邦伺服器

帳號、雲端存檔、排行榜。跑在 Cloudflare Workers 的免費方案，資料存在一個 Durable Object 的 SQLite 裡。

| 檔案 | 內容 |
| --- | --- |
| `src/worker.js` | 網址對應、跨網站存取、回應格式 |
| `src/pawtopia.js` | 帳號、登入、存檔、排行榜與資料表 |
| `src/rules.js` | 檢查外面送來的資料。公司名規則直接用遊戲的 `src/lib/companyName.ts` |
| `src/secrets.js` | 密碼與登入憑證 |
| `tests/` | 在本機模擬器裡把每個網址打過一遍 |

端點說明：[存檔](../docs/saves-api.md)、[排行榜](../docs/leaderboard-api.md)、[事件](../docs/events-api.md)。

## 本機跑

需要 Node 24。

```bash
cd server && npm install
npm test
npm run dev
```

遊戲要連本機伺服器時，在專案根目錄執行：

```bash
VITE_API_BASE_URL=http://localhost:8787/api/v1 npm run dev
```

## 部署

```bash
npx wrangler login
npm run deploy
```

正式網址是 `https://pawtopia.a-wait-rooms.workers.dev/api/v1`。網址改了，要同步改根目錄的 `.env.production`、`.env.development`、`.env.example`，再 push 讓遊戲重新發佈。

## 免費額度

| 動作 | 寫入筆數 |
| --- | --- |
| 註冊 | 2 |
| 登入、每天延長登入 | 2 |
| 存檔 | 1 |

遊戲每過 3 天存一次，一倍速一小時約 80 筆，三倍速約 240 筆。Cloudflare 每天給 10 萬筆，同一個帳號的所有服務共用，所以存檔一天最多收 3 萬筆（`src/pawtopia.js` 的 `savesADay`），不會把其他遊戲擠掉。額度在台灣時間早上 8 點重算，超過只會停用到那時候，不會收費。

## 帳號安全

- 密碼加鹽後用 PBKDF2-SHA-512 算 20 萬輪才存。登入憑證也只存雜湊。
- 一次登入一張憑證，有在玩就每天自動延長，30 天沒玩要重新登入。登出後那張立刻失效，其他裝置不受影響。
- 同一個網路位址一分鐘最多試 10 次註冊或登入。位址只放在記憶體，不存。
- 沒有「忘記密碼」：伺服器不寄信，忘了只能註冊新帳號。
