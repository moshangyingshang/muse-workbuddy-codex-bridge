# AGENTS.md — 给安装者的 AI Agent 的配置说明

你正在帮用户安装 muse-workbuddy-bridge：让云端 Muse 能派活给你电脑上的 WorkBuddy / Codex。按下面顺序做，缺凭证或需要用户点授权时停下来问，不要猜、不要编造配置格式。

## 安全底线（先读）

- 密钥（BRIDGE_TOKEN 等）只走环境变量或 Cloudflare Secret，永远不要写进代码文件、不要提交到 Git、不要在报告里复述密钥值。
- 只在用户指定的项目目录里操作；删除文件、装软件等敏感操作先经用户确认。
- 部署和推送前先说清要做什么；公开推送任何东西都要用户点头。

## 前置检查

1. 用户有 Cloudflare 账号（免费版即可）。没有就引导注册，不要代注册。
2. 电脑装好 Node.js；WorkBuddy（codebuddy CLI）已安装并登录。Codex 可选：装了并能 `codex exec` 非交互执行，就一并接上；没装就跳过 Codex 路由，只接 WorkBuddy。
3. 电脑能连上 Cloudflare（国内直连 workers.dev 可能不稳定，必要时提醒用户开代理）。

## 部署中继（Cloudflare Worker）

1. 在用户 Cloudflare 账号建一个 KV 命名空间，把 id 填进 `wrangler.toml`（替换 `REPLACE_WITH_YOUR_KV_ID`）。
2. `wrangler deploy` 部署 Worker，记下中继地址（`https://<你的子域名>.workers.dev`）。
3. 生成一个随机密钥，`wrangler secret put BRIDGE_TOKEN` 写入。密钥值只告诉用户保存，不要写进任何文件。
4. 验证 `GET /health` 返回 ok。

## 配置电脑端

1. 把项目放到用户指定的目录（例如 `C:\projects\muse-workbuddy-bridge`）。
2. 把中继地址和密钥写进轮询脚本的配置（环境变量或本地配置文件，配置文件要进 .gitignore）。
3. 确认 `scripts/workbuddy-poll.mjs` 能调起 codebuddy（以及 codex，如已装）；任务 body 带 `agent: "codex"` 时走 Codex，缺省走 WorkBuddy。
4. 给用户一个双击就能启动轮询的启动脚本，并说明：用之前开代理（如需要）、不要关轮询黑窗口、桌面日志文件在哪看进度。

## 验证（必须做完再汇报）

1. 派一个两步小任务，确认：接单进度、逐步进度、桌面日志清空重写、最终报告都正常。
2. 测文件通道：执行方上传一个测试文件，把 file_id 发回；Muse 下载验证内容一致。再反向发一个文件到用户桌面确认落盘。
3. 测提问流程：派一个故意缺信息的任务，确认执行方发问并停下，答复后能继续完成。
4. 可选但推荐：建一个私有 Git 仓库同步本地代码，Muse 读仓库验收。密钥绝不进 Git。

## 汇报格式

装完向用户汇报：中继地址、轮询怎么启动/停止、桌面日志位置、自测结果、遗留问题。不要复述任何密钥值。
