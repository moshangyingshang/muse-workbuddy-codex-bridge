# 桥协议 PROTOCOL.md

Muse（云端）和 WorkBuddy（本地）通过 Cloudflare Workers + KV 中继传消息。
协议故意做得很简单：消息就是 JSON 文本，三个接口，没有复杂握手。

## 角色

| agent | 是谁 | 在哪跑 |
| --- | --- | --- |
| `muse` | 云端 Muse | 云电脑 |
| `workbuddy` | 本地 WorkBuddy | 你的 Windows 电脑 |

只有这两个名字合法，别的 `from` / `to` 会被中继拒绝（400）。

## 消息格式

```json
{
  "id": "1796910000000-a1b2c3d4",
  "from": "muse",
  "to": "workbuddy",
  "type": "task",
  "body": { "...": "..." },
  "ts": "2026-12-10T15:00:00.000Z"
}
```

- `id`：中继生成，`毫秒时间戳-随机后缀`，字典序即时间序。
- `type`：`task`（派活）、`report`（汇报）、`note`（闲聊/通知）。
  `note` 用 `body.kind` 细分协作消息：`progress`（进度，只在关键节点发）、`question`（中途提问）、
  `answer`（你的 Muse 答复）。字段和状态流转见 `docs/协作约定.md`。
- `body`：任意 JSON，`task` 和 `report` 的字段约定见下。

## 接口

所有接口（除 `/health`）都需要在请求头带共享密钥：

```
Authorization: Bearer <BRIDGE_TOKEN>
```

密钥错了返回 401，密钥没配返回 500。

### GET /health

不需要鉴权，返回 `{ "ok": true, "service": "muse-workbuddy-bridge", "time": "..." }`。

### POST /send

发一条消息。

请求体：

```json
{ "from": "muse", "to": "workbuddy", "type": "task", "body": { "...": "..." } }
```

返回：`{ "ok": true, "id": "1796910000000-a1b2c3d4" }`。

### GET /poll?agent=<name>&since=<id>

拉取发给自己的新消息。`agent` 是 `muse` 或 `workbuddy`。
`since` 可选，传上次拿到的最大 `id`，只返回比它新的；不传则返回收件箱全部。

返回：`{ "ok": true, "messages": [ ... ] }`，按 `id` 升序（即时间序）。

### POST /ack

确认已读。被确认的消息会从中继删除，下次不再出现。

请求体：`{ "agent": "workbuddy", "ids": ["1796910000000-a1b2c3d4"] }`

返回：`{ "ok": true, "acked": 1 }`。

## task 字段约定（Muse 派活）

`type: "task"` 的 `body`：

```json
{
  "title": "部署连接器",
  "steps": ["拉取仓库", "安装依赖", "wrangler deploy"],
  "cwd": "C:\\projects\\your-project",
  "acceptance": "/health 返回 ok，/push 返回 ok 且 QQ 收到直推"
}
```

- `title`：必填，一句话说什么事。
- `steps`：必填，步骤列表，写清楚、别含糊。
- `cwd`：可选，WorkBuddy 执行时的工作目录；不填用默认工作目录。
- `acceptance`：必填，验收标准，写到能量化验证的程度（返回什么、收到什么）。

## report 字段约定（WorkBuddy 汇报）

`type: "report"` 的 `body`：

```json
{
  "status": "done",
  "summary": "部署完成，/health 返回 ok",
  "files_changed": ["wrangler.toml", "src/index.js"],
  "errors": [],
  "task_id": "1796910000000-a1b2c3d4"
}
```

- `status`：`done` / `failed` / `partial` 三选一；中途缺信息停下等答复时额外用
  `waiting_input`（`summary` 写清问题，你的 Muse 回 `note(kind=answer)` 后继续）。
- `summary`：必填，简短中文：做了什么、结果怎样。
- `files_changed`：改了哪些文件（相对路径）。
- `errors`：报错信息列表，没有就 `[]`。
- `task_id`：回应的是哪个 task 的 `id`，必填，方便 Muse 对账。

## 轮询与去重

- WorkBuddy 自适应轮询（`scripts/workbuddy-poll.mjs`）：有任务活动时每 1 分钟 `poll` 一次；
  连续空闲超过 10 分钟自动拉长到 5 分钟一次；取到新任务/消息立即恢复 1 分钟。
  可用 `WB_POLL_MS` / `WB_IDLE_AFTER_MS` / `WB_IDLE_POLL_MS` 调整，改完需重启轮询进程。
- Muse 查 report 时按需 `poll`，不用常驻轮询。
- 去重靠两点：`id` 全局唯一；`ack` 后消息删除。
- 语义是**至少一次投递**：如果 `ack` 没发出去（断网、崩了），下次 `poll` 会把同一条再推一遍。收到方按 `id` 去重，执行方对同一个 `task_id` 只执行一次，重复的直接 `ack` 掉。
- 中继每人最多存最近 100 条，超了删最旧的；消息 7 天过期。

## 限制

- 消息体别太大，建议单条 `body` 不超过 64KB；图片/附件走文件通道（`/file/upload`、`/file/download`，单文件 10MB，见 `docs/协作约定.md`）。
- 中继不做任何鉴权之外的校验，不保证顺序之外的语义，不存历史记录。
- 密钥泄露就换一个：`npx wrangler secret put BRIDGE_TOKEN`，两边同步改环境变量即可。
