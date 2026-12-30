# DogOffice 事件 API

前端在升級辦公室、買設施時會送出通知。

> 規格版本：draft-2（2026-12-30，伺服器搬到 Cloudflare Workers，事件改成只收不存）
> 基準 API base：`https://pawtopia.a-wait-rooms.workers.dev/api/v1`

| Method | Path | Auth |
|--------|------|------|
| POST   | `/events` | Bearer |

```json
{ "type": "office_upgrade", "payload": { "from_level": 2, "to_level": 3 } }
```

| type | 觸發時機 | payload |
|------|---------|---------|
| `office_upgrade` | 升辦公室成功 | `{ from_level, to_level }` |
| `buy_shop_item` | 買設施 / 升級設施 | `{ item_id, level }` |

伺服器回 `{ "code": 0, "message": "ok", "data": null }`，內容不會存下來：沒有地方讀這些資料，存了只會用掉每天的免費寫入額度。之後要做統計時，在 `server/src/worker.js` 的 `POST /events` 接上儲存就好。

前端送出後不等結果，失敗也不影響遊戲。
