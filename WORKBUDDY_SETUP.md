# WorkBuddy 本地侧安装指南 WORKBUDDY_SETUP.md

> 等电脑恢复了再照做。现在断电，本地这头先不用装，先看懂就行。

## 你要先准备好的东西

| 东西 | 说明 |
| --- | --- |
| `BRIDGE_TOKEN` | 你自己编一串随机字符（比如 32 位字母数字），Muse 那边和 WorkBuddy 这边填同一个 |
| 中继 Worker 的 URL | 部署完中继后得到，形如 `https://muse-workbuddy-bridge.<你的子域名>.workers.dev` |
| WorkBuddy 的工作目录 | 比如 `C:\projects`，任务里没写 `cwd` 时默认用它 |
| codebuddy CLI | 官方命令行，和 WorkBuddy 桌面端同一套引擎（见下） |

## 接法 A（推荐）：codebuddy CLI + 轮询脚本

Muse 派活 -> 中继 -> 脚本每分钟拉一次 -> 调 codebuddy 执行 -> 执行完把 report 发回中继，全自动，不用你动手。

### 1. 装 codebuddy CLI

```powershell
npm install -g @tencent-ai/codebuddy-code
```

装完先在终端里跑一次登录（只用做一次，交互式）：

```powershell
codebuddy
```

按提示登录。登录完确认能跑：

```powershell
codebuddy -p --dangerously-skip-permissions
# 输入一句 "你好"，回车，看它回不回
```

### 2. 拿轮询脚本

本项目 `scripts/workbuddy-poll.mjs` 就是轮询脚本，复制到你电脑上（比如 `C:\projects\muse-workbuddy-bridge\scripts\`）。

它只读两个环境变量：

```powershell
$env:BRIDGE_URL = "https://muse-workbuddy-bridge.<你的子域名>.workers.dev"
$env:BRIDGE_TOKEN = "<你编的那串密钥>"
```

可选项：`WB_POLL_MS`（轮询间隔毫秒，默认 60000）、`WB_TIMEOUT_MS`（单个任务超时毫秒，默认 600000）、`WB_LOG`（日志文件路径，默认 `./bridge.log`）。

### 3. 先手动跑一次验证

```powershell
cd C:\projects\muse-workbuddy-bridge
node scripts/workbuddy-poll.mjs
```

看到日志里出现 `workbuddy-poll 启动，开始轮询中继` 就说明通了。让 Muse 发一个测试 task 过来，看它能不能执行并回 report。验证通过后再长期跑。

### 4. 长期跑（二选一）

- **常驻**：开一个终端一直跑着 `node scripts/workbuddy-poll.mjs`。
- **任务计划程序**：建一个每分钟触发一次的任务，执行 `node C:\projects\muse-workbuddy-bridge\scripts\workbuddy-poll.mjs`。注意每次触发都会启动一个新进程，脚本本身是常驻循环，建议用常驻方式，别用每分钟启动一次。

### 脚本行为

- 每分钟 `poll` 一次中继，只处理发给 `workbuddy` 的消息。
- 拿到 `task` 就调 `codebuddy -p --dangerously-skip-permissions` 执行，prompt 走 stdin，工作目录用 task 里的 `cwd`。
- 执行完（成功或失败）都把 `report` 发回中继，再 `ack` 掉这条 task。
- 任务失败、codebuddy 没装、网络断了，都会写日志（`bridge.log`）并且发 `failed` 报告，**绝不静默丢任务**。
- `ack` 没发出去时，下次 `poll` 会把同一条再推一遍，脚本按 `task_id` 去重，不会重复执行。

## 接法 B（备用）：桌面端手动复制

不想装 CLI 也行，就当传话筒，但比以前省事：

1. 打开 WorkBuddy 桌面端，新建任务。
2. 把 Muse 发来的 task 内容（title + steps + acceptance）复制进输入框，选 Craft 模式，发送。
3. 干完后把结果（做了什么、改了哪些文件、有没有报错）复制回来，告诉 Muse。

这个办法不用装任何东西，但每次都要你手动复制，不适合长期用。

## 禁忌

- 不替你注册账号、不替你点 OAuth 授权，这些必须你本人做。
- `BRIDGE_TOKEN` 只放环境变量，**绝不写进 git、绝不写进代码文件**。
- 脚本失败不要超过 3 次重试，写日志、发 `failed` 报告，等 Muse 决定下一步。
- 任务里没写 `cwd` 时不要在敏感目录执行（比如桌面、下载、含密钥的目录）。
