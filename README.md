# muse-workbuddy-bridge

> **一句话安装**：把下面这句话发给你的 Muse，它会照着本仓库的 `AGENTS.md` 帮你装好：
>
> 「帮我安装这个桥：https://github.com/moshangyingshang/muse-workbuddy-bridge ，按仓库里的 AGENTS.md 一步步来，缺什么凭证就停下来问我。」

让云端的 Muse 和你电脑上的 WorkBuddy / Codex 真正协作起来：Muse 规划拆活、验收结果，WorkBuddy 和 Codex 在你的电脑上执行，中间不需要你传话。

## 它解决什么问题

Muse 住在云端，碰不到你的电脑；WorkBuddy / Codex 住在你的电脑上，能改代码、装软件、操控 Blender，但没有你的长期记忆，也不主动找你。这个桥把两边连起来：

- **派活**：Muse 把任务发到中继，你电脑上的轮询脚本取走，按任务标记分给 WorkBuddy 或 Codex 执行。
- **进度可见**：接单先报进度，每完成一步汇报一次，桌面日志文件实时记录，干到哪一步一目了然。
- **卡住能提问**：信息不足时执行方停下来发问，Muse 答复后断点续跑，不猜、不重复执行。
- **文件通道**：图片、文档、压缩包双向传输（单文件 10MB 内），执行方生成的图 Muse 能直接看，Muse 做的文件能直接落到你的电脑。
- **代码共享**：配合一个私有 Git 仓库，执行方改完代码推上去，Muse 直接读仓库验收，不用听转述。

## 架构

```
Muse（云端） ──HTTPS──> 中继 Worker（Cloudflare，免费版） <──轮询── 你的电脑
                              │                                    ├─ WorkBuddy（codebuddy CLI）
                              └─ KV 存消息和临时文件                └─ Codex（codex exec）
```

- 中继是跑在你自己 Cloudflare 账号上的一个 Worker，只存消息和临时文件，不经过任何公开中转地址。
- 电脑端是一个 Node 轮询脚本，每分钟取一次任务，调起 codebuddy 或 codex 非交互执行，再把进度和报告发回中继。
- 全部通信走 HTTPS + Bearer 密钥，密钥只存在你自己的配置里，不进代码仓库。

## 快速开始

推荐用上面的一句话安装，让你的 Muse 照 `AGENTS.md` 自动配置。手动装的话概要如下：

1. 准备：Cloudflare 账号（免费版够用）、电脑上装好 Node.js、WorkBuddy（codebuddy CLI 已登录）；Codex 可选，装了就能派建模等专活。
2. 部署中继：`wrangler.toml` 里把 KV id 换成你自己的，`wrangler deploy`，再用 `wrangler secret put BRIDGE_TOKEN` 设置一个你自己生成的随机密钥。
3. 配置电脑端：把中继地址和密钥写进轮询脚本的配置（环境变量），双击启动脚本，看到轮询窗口跑起来即可。
4. 验证：让 Muse 派一个小任务，看桌面日志和进度汇报是否正常。

电脑需要保持开机并能连上中继（国内直连 workers.dev 可能不稳定，必要时开代理）。

## 协作约定

消息类型、任务状态流转（submitted → working → input-required → completed / failed）、桌面日志规矩、交叉复核规矩，见 `docs/协作约定.md`。协议细节见 `PROTOCOL.md`。

## 安全说明

- 密钥只走环境变量 / Cloudflare Secret，永远不要写进代码或提交到 Git。
- 中继只在你自己的账号之间流转消息和文件，文件 7 天自动过期。
- 执行方在你的电脑上以你的权限运行，只派你信任的任务；删除文件、装软件等敏感操作建议先经你确认。

## License

MIT
