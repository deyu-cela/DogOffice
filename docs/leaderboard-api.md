# DogOffice 排行榜 API

豪華總部達成榜：記錄每個玩家花幾天達成。伺服器程式在 [`server/`](../server/README.md)。

> 規格版本：draft-7（2026-12-30，伺服器搬到 Cloudflare Workers，舊紀錄沒有搬過來。拿掉前端沒有用到的欄位，也不再公開帳號）
> 基準 API base：`https://pawtopia.a-wait-rooms.workers.dev/api/v1`

| Method | Path | Auth | 說明 |
|--------|------|------|------|
| GET    | `/leaderboard` | 可省略 | 前 N 名，加上自己的最佳紀錄 |
| POST   | `/leaderboard` | Bearer | 送出一筆達成紀錄 |
| POST   | `/leaderboard/run` | Bearer | 前端開新局時會呼叫。伺服器只回時間，不記錄 |

回應格式同其他端點：`{ code, message, data }`。

## 紀錄

```json
{
  "company_name": "旺財事務所",
  "days": 58,
  "money": 52340,
  "staff_count": 9,
  "submitted_at": "2026-12-30T10:20:30.000Z"
}
```

| 欄位 | 範圍 | 說明 |
|------|------|------|
| `company_name` | 2-8 字，中文、英數、空白，不含不雅字詞 | 榜上顯示的名字。規則跟前端共用 `src/lib/companyName.ts` |
| `days` | 1-1825 的整數 | 達成時的天數，主排序 |
| `money` | 0 以上的整數 | 達成時的資金 |
| `staff_count` | 0-100 的整數 | 達成時的員工數 |
| `submitted_at` | ISO 時間 | 伺服器填的時間 |

帳號可能是 email，所以任何人看得到的回應裡都沒有帳號。

## GET `/leaderboard`

`limit` 預設 10，上限 50。排序是 `days` 少的在前，同天數比 `money` 多，再同就比誰先送。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "entries": [{ "company_name": "旺財事務所", "days": 58, "money": 52340, "staff_count": 9, "submitted_at": "..." }],
    "me": { "rank": 1, "entry": { "company_name": "旺財事務所", "days": 58, "money": 52340, "staff_count": 9, "submitted_at": "..." } }
  }
}
```

`me` 只在帶了有效的 Bearer token、而且這個人有紀錄時才出現。

## POST `/leaderboard`

Body 是上表除了 `submitted_at` 以外的四個欄位。每個人只留最好的一筆，比較差的送上來不會蓋掉。

```json
{ "code": 0, "message": "ok", "data": { "id": 42, "rank": 5, "total": 120 } }
```

`rank` 是這個人最佳紀錄的名次，`total` 是榜上的總人數。

成績由遊戲算好送出，伺服器只檢查範圍，擋不了刻意造假的人。

| code | HTTP | 意義 |
|------|------|------|
| 4002 | 400 | 欄位超出範圍，或公司名不合規則 |
| 4010 | 401 | 未登入 / token 失效 |

## 前端行為

- 達成豪華總部時先存本機紀錄，再 `POST /leaderboard`。失敗不重試，本機紀錄還在。
- 打開排行榜只打一次 `GET /leaderboard`，失敗時顯示本機紀錄。
