# Muse ↔ WorkBuddy 桥

云端 Muse 和本地 WorkBuddy 之间的消息中继。目标：老大不用在中间传话，
Muse 直接给 WorkBuddy 派活，WorkBuddy 干完汇报回来，Muse 检查完再告诉老大。

## 架构（文字版）

```
云端 Muse                          本地 WorkBuddy（Windows）
    │                                     │
    │  POST /send task                    │  每分钟 GET /poll
    ▼                                     ▼
┌─────────────────────────┐      ┌──────────────────────┐
│  Cloudflare Workers     │      │  workbuddy-poll.mjs  │
│  muse-workbuddy-bridge  │◄────►│  → codebuddy CLI     │
│  + KV（两个收件箱）      │      │  → POST /send report │
└─────────────────────────┘      └──────────────────────┘
    │                                     │
    │  GET /poll 拿 report                │  POST /ack
    ▼                                     ▼
  Muse 检查 → 告诉老大
```

- 中继只负责存消息、转发消息，不执行任何任务。
- 鉴权靠一个共享密钥 `BRIDGE_TOKEN`，两边填同一个。
- 消息 7 天过期，每人最多存最近 100 条。

## 目录结构

```
muse-workbuddy-bridge/
├── LICENSE                    MIT
├── README.md                  本文件
├── PROTOCOL.md                桥协议：消息格式、task/report 字段、轮询去重
├── WORKBUDDY_SETUP.md         WorkBuddy 本地侧安装指南（等电脑恢复了再照做）
├── MUSE_USAGE.md              Muse 侧用法：curl / Python 发 task、查 report
├── wrangler.toml              Worker 配置模板（KV id 是占位符）
├── package.json               npm 脚本（test / deploy）
├── .gitignore                 node_modules / .wrangler / .dev.vars
├── src/
│   └── index.js               中继 Worker：/health、/send、/poll、/ack
└── scripts/
    ├── selftest.mjs           本地自测：模拟完整闭环，不联网
    └── workbuddy-poll.mjs     WorkBuddy 本地轮询脚本（Node.js）
```

## 部署步骤（中继）

需要 Cloudflare 账号，不用服务器，全是免费版。

```bash
# 1. 登录（浏览器点一次）
npx wrangler login

# 2. 建 KV，记下返回的 id
npx wrangler kv namespace create BRIDGE_KV

# 3. 把 id 填进 wrangler.toml，把 REPLACE_WITH_YOUR_KV_ID 换掉

# 4. 设共享密钥（自己编一串随机字符，两边填同一个）
npx wrangler secret put BRIDGE_TOKEN

# 5. 部署
npx wrangler deploy

# 6. 验证
curl https://muse-workbuddy-bridge.<你的子域名>.workers.dev/health
# {"ok":true,"service":"muse-workbuddy-bridge","time":"..."}
```

## 本地测试（不用部署）

```bash
node scripts/selftest.mjs
```

模拟 muse 发 task → workbuddy 收到 → 回 report → muse 收到的完整闭环，
10 组检查全过才算协议没问题。

## WorkBuddy 那头（等电脑恢复）

照 `WORKBUDDY_SETUP.md` 做，两种接法：

- **A（推荐）**：装 codebuddy CLI，跑 `scripts/workbuddy-poll.mjs`，每分钟自动拉 task、执行、回 report。
- **B（备用）**：桌面端手动复制任务内容。

## 禁忌

- `BRIDGE_TOKEN` 只放 `wrangler secret` 和本地环境变量，绝不写进代码或 git。
- 不要把真实邮箱、密钥、token 写进任何文件，只留占位符。
- 中继不存历史记录，重要结论以 Muse 检查完告诉老大的为准。
