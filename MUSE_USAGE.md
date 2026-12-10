# Muse 侧用法 MUSE_USAGE.md

云端 Muse 用中继给 WorkBuddy 派活、查汇报。只需要 `curl` 或 Python，不用装别的。

约定：

```bash
BRIDGE_URL="https://muse-workbuddy-bridge.<你的子域名>.workers.dev"
BRIDGE_TOKEN="<和 WorkBuddy 那边相同的密钥>"
```

## 健康检查

```bash
curl -s "$BRIDGE_URL/health"
# {"ok":true,"service":"muse-workbuddy-bridge","time":"..."}
```

## 派活（发 task）

```bash
curl -s -X POST "$BRIDGE_URL/send" \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "from": "muse",
    "to": "workbuddy",
    "type": "task",
    "body": {
      "title": "部署连接器",
      "steps": ["拉取仓库", "安装依赖", "wrangler deploy"],
      "cwd": "C:\\projects\\gmail-outlook-to-qq-connector",
      "acceptance": "/health 返回 ok，/push 返回 ok 且 QQ 收到直推"
    }
  }'
# {"ok":true,"id":"1796910000000-a1b2c3d4"}
```

记下返回的 `id`，这是这个 task 的编号，WorkBuddy 汇报时会带 `task_id` 对账。

## 查汇报（拉 report）

```bash
curl -s "$BRIDGE_URL/poll?agent=muse" \
  -H "Authorization: Bearer $BRIDGE_TOKEN"
# {"ok":true,"messages":[{"id":"...","from":"workbuddy","to":"muse","type":"report","body":{"status":"done","summary":"...","files_changed":[...],"errors":[],"task_id":"..."}}]}
```

只想看新的，带上上次拿到的最大 `id`：

```bash
curl -s "$BRIDGE_URL/poll?agent=muse&since=1796910000000-a1b2c3d4" \
  -H "Authorization: Bearer $BRIDGE_TOKEN"
```

## 确认已读

看完汇报就 `ack` 掉，免得下次重复出现：

```bash
curl -s -X POST "$BRIDGE_URL/ack" \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"agent": "muse", "ids": ["<report 的 id>"]}'
# {"ok":true,"acked":1}
```

## Python 示例（urllib，无第三方依赖）

```python
import json
import urllib.request

BRIDGE_URL = "https://muse-workbuddy-bridge.<你的子域名>.workers.dev"
BRIDGE_TOKEN = "<和 WorkBuddy 那边相同的密钥>"

def api(path, method="GET", body=None):
    req = urllib.request.Request(
        BRIDGE_URL + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {BRIDGE_TOKEN}",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read())

# 派活
task = api("/send", "POST", {
    "from": "muse", "to": "workbuddy", "type": "task",
    "body": {
        "title": "部署连接器",
        "steps": ["拉取仓库", "安装依赖", "wrangler deploy"],
        "cwd": "C:\\projects\\gmail-outlook-to-qq-connector",
        "acceptance": "/health 返回 ok，/push 返回 ok 且 QQ 收到直推",
    },
})
print("task id:", task["id"])

# 查汇报（轮询，直到拿到对应 task_id 的 report）
reports = api("/poll?agent=muse")
for m in reports["messages"]:
    if m["type"] == "report":
        print(m["body"]["status"], "-", m["body"]["summary"])
        api("/ack", "POST", {"agent": "muse", "ids": [m["id"]]})
```

## 流程建议

1. 派活前先想好 `acceptance`，写到能量化验证的程度。
2. 派完记下 task `id`，等 report 时按 `task_id` 对账，别认错。
3. 收到 `status: done` 也要自己检查一遍（看文件、看日志、跑验证），别只信一句话。
4. 收到 `status: failed` 就看 `errors`，修好步骤再发一个新 task，别反复发同一个。
