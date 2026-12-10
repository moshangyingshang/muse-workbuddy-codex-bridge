#!/usr/bin/env node
// WorkBuddy 本地侧轮询脚本：每分钟 poll 一次中继，拿到 task 就调 codebuddy CLI 执行，
// 执行完把 report 发回中继。任务绝不静默丢失：失败也发 report、也写日志。
//
// 环境变量（只读这两个，外加可选项）：
//   BRIDGE_URL      中继 Worker 地址，例如 https://muse-workbuddy-bridge.<你的子域名>.workers.dev
//   BRIDGE_TOKEN    共享密钥（和 Worker 上设的 BRIDGE_TOKEN 相同）
//   WB_POLL_MS      轮询间隔毫秒，默认 60000（1 分钟）
//   WB_TIMEOUT_MS   单个任务超时毫秒，默认 600000（10 分钟）
//   WB_LOG          日志文件路径，默认 ./bridge.log
//
// 用法：node scripts/workbuddy-poll.mjs
// 长期跑：Windows 用任务计划程序每分钟跑一次，或直接常驻；macOS/Linux 用 cron 或 systemd。
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const BRIDGE_URL = process.env.BRIDGE_URL || "";
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const POLL_INTERVAL_MS = Number(process.env.WB_POLL_MS || 60_000);
const TIMEOUT_MS = Number(process.env.WB_TIMEOUT_MS || 600_000);
const LOG_FILE = process.env.WB_LOG || "./bridge.log";

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // 日志写不进也不影响主流程
  }
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${BRIDGE_URL}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`);
  return res.json();
}

// 调官方 codebuddy CLI：prompt 走 stdin，和 WorkBuddy 桌面端同一套引擎
function runCodebuddy(prompt, cwd) {
  return new Promise((resolve) => {
    const child = spawn("codebuddy", ["-p", "--dangerously-skip-permissions"], {
      cwd,
      shell: false,
      timeout: TIMEOUT_MS,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function handleTask(msg) {
  const task = msg.body || {};
  const title = task.title || msg.id;
  const cwd = task.cwd || process.cwd();
  const prompt = [
    `任务：${title}`,
    ...(task.steps || []).map((s, i) => `${i + 1}. ${s}`),
    task.acceptance ? `验收标准：${task.acceptance}` : "",
    "完成后请用简短中文汇报：做了什么、改了哪些文件、有没有报错。",
  ]
    .filter(Boolean)
    .join("\n");
  log(`执行任务 ${msg.id}：${title}（cwd=${cwd}）`);
  const result = await runCodebuddy(prompt, cwd);
  const ok = result.code === 0;
  const report = {
    status: ok ? "done" : "failed",
    summary:
      (ok ? "完成：" : "失败：") + title + (result.out ? `\n${result.out.slice(-2000)}` : ""),
    files_changed: [],
    errors: ok ? [] : [result.err.slice(-1000) || `codebuddy 退出码 ${result.code}`],
    task_id: msg.id,
  };
  await api("/send", {
    method: "POST",
    body: { from: "workbuddy", to: "muse", type: "report", body: report },
  });
  log(`任务 ${msg.id} 已汇报：${report.status}`);
}

async function tick() {
  try {
    const data = await api("/poll?agent=workbuddy");
    const messages = data.messages || [];
    for (const msg of messages) {
      if (msg.type !== "task") {
        // 非任务消息（note 等）直接确认，免得积压
        await api("/ack", { method: "POST", body: { agent: "workbuddy", ids: [msg.id] } });
        continue;
      }
      try {
        await handleTask(msg);
      } catch (e) {
        log(`任务 ${msg.id} 处理异常：${e.message}`);
        // 处理异常也要回一个 failed report，别让 Muse 干等
        try {
          await api("/send", {
            method: "POST",
            body: {
              from: "workbuddy",
              to: "muse",
              type: "report",
              body: {
                status: "failed",
                summary: `任务处理异常：${msg.body?.title || msg.id}`,
                files_changed: [],
                errors: [String(e.message).slice(0, 1000)],
                task_id: msg.id,
              },
            },
          });
        } catch {
          // report 发不出去就记日志，下一轮靠 ack 未删的消息重投
          log(`任务 ${msg.id} 的失败报告发送失败，等待重试`);
          continue;
        }
      }
      await api("/ack", { method: "POST", body: { agent: "workbuddy", ids: [msg.id] } });
    }
  } catch (e) {
    log(`轮询失败：${e.message}`);
  }
}

if (!BRIDGE_URL || !BRIDGE_TOKEN) {
  console.error("请先设置环境变量 BRIDGE_URL 和 BRIDGE_TOKEN");
  process.exit(1);
}

log("workbuddy-poll 启动，开始轮询中继");
await tick();
setInterval(tick, POLL_INTERVAL_MS);
