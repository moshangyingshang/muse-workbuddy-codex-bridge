#!/usr/bin/env node
// 执行方汇报小工具：给你的 Muse 发一条进度/提问 note，同时往桌面日志追加一行。
// 轮询脚本在派活时会把 task_id 和执行方写进任务提示，执行方每完成一步就调用一次：
//
//   node scripts/bridge-note.mjs --task <任务号> --agent <workbuddy|codex> \
//        --kind progress --text "第 1 步已完成：拉取了仓库"
//
// 遇到缺信息、需要拍板时（不要猜）：
//   node scripts/bridge-note.mjs --task <任务号> --agent <workbuddy|codex> \
//        --kind question --text "要保存到哪个目录？"
//
// 配置来源：环境变量 BRIDGE_URL / BRIDGE_TOKEN（和轮询脚本同一套）。
// 中继发不出去也不让执行方卡住：照样写日志和本地状态，退出码仍是 0。
import path from "node:path";
import { appendDesktopLog, PROJECT_ROOT, updateState } from "./bridge-lib.mjs";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const taskId = arg("task") || process.env.WB_CURRENT_TASK_ID || "";
const agent = (arg("agent") || process.env.WB_CURRENT_AGENT || "workbuddy").toLowerCase();
const kind = (arg("kind") || "progress").toLowerCase();
const text = arg("text") || "";

if (!taskId) {
  console.error("缺少 --task 任务号");
  process.exit(2);
}
if (!text) {
  console.error("缺少 --text 一句话内容");
  process.exit(2);
}
if (!["progress", "question"].includes(kind)) {
  console.error("--kind 只能是 progress 或 question");
  process.exit(2);
}

const BRIDGE_URL = process.env.BRIDGE_URL || "";
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";

// 本地状态：progress 供答复后拼“已完成情况”，question 供轮询脚本识别 waiting_input
updateState((state) => {
  if (kind === "progress") {
    if (!Array.isArray(state.progress[taskId])) state.progress[taskId] = [];
    state.progress[taskId].push(text);
  } else {
    state.question[taskId] = text;
  }
});

const label = kind === "question" ? "提问" : "进度";
appendDesktopLog(`${label}（${agent}）：${text}`);

async function send() {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) return { ok: false, reason: "未配置 BRIDGE_URL / BRIDGE_TOKEN" };
  try {
    const res = await fetch(`${BRIDGE_URL}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({
        from: "workbuddy",
        to: "muse",
        type: "note",
        body: {
          kind,
          task_id: taskId,
          agent,
          status: kind === "question" ? "input-required" : "working",
          text,
          ts: new Date().toISOString(),
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return { ok: res.ok, reason: res.ok ? "" : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  }
}

const result = await send();
if (result.ok) {
  console.log(`已汇报${label}（任务 ${taskId}，执行方 ${agent}，工具 ${path.basename(PROJECT_ROOT)}/bridge-note）`);
} else {
  // 不打印 URL/token，只说明没送达，让执行方继续干活
  console.error(`进度已写日志，但没发到中继：${result.reason}`);
}
