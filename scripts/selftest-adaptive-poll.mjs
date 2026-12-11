#!/usr/bin/env node
// 自适应轮询自测：本地假中继 + 加速后的时间参数，验证三件事：
//   1) 有活动时按基础间隔轮询；
//   2) 连续空闲超过阈值后自动拉长间隔；
//   3) 空闲期来任务后立即恢复基础间隔。
// 不联网、不调模型：执行方用临时目录里的假 stub。
//
// 生产默认是 1 分钟 / 10 分钟 / 5 分钟；这里按 1 秒 / 3 秒 / 5 秒等比缩小，
// 跑一遍约 15-20 秒，逻辑与生产完全同一份代码。
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE_MS = 1000;
const IDLE_AFTER_MS = 3000;
const IDLE_MS = 5000;

const tmp = mkdtempSync(path.join(os.tmpdir(), "wb-poll-selftest-"));
const desktopLog = path.join(tmp, "desktop.log");
const pollLog = path.join(tmp, "poll.log");
const stateFile = path.join(tmp, "state.json");
const lockFile = path.join(tmp, "poll.lock");
const stub = path.join(tmp, "stub.mjs");
writeFileSync(stub, 'console.log("stub done");\n', "utf8");

const hits = []; // 每次 /poll 的到达时间
const sent = []; // 执行方发回的 /send、/ack
let queue = [];
const taskId = `selftest-task-${Date.now()}`;
let taskInjectedAt = 0;
let taskReportAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function json(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/poll") {
    hits.push(Date.now());
    const messages = queue;
    queue = [];
    return json(res, 200, { ok: true, messages });
  }
  if (req.method === "POST" && (url.pathname === "/send" || url.pathname === "/ack")) {
    let raw = "";
    req.on("data", (d) => {
      raw += d;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        // ignore
      }
      sent.push({ path: url.pathname, at: Date.now(), body });
      if (url.pathname === "/send" && body.type === "report" && body.body?.task_id === taskId) {
        taskReportAt = Date.now();
      }
      json(res, 200, { ok: true, ids: [] });
    });
    return;
  }
  if (url.pathname === "/health") return json(res, 200, { ok: true });
  json(res, 404, { ok: false });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const child = spawn(process.execPath, [path.join(ROOT, "scripts", "workbuddy-poll.mjs")], {
  cwd: tmp,
  env: {
    ...process.env,
    BRIDGE_URL: `http://127.0.0.1:${port}`,
    BRIDGE_TOKEN: "selftest-token",
    WB_POLL_MS: String(BASE_MS),
    WB_IDLE_AFTER_MS: String(IDLE_AFTER_MS),
    WB_IDLE_POLL_MS: String(IDLE_MS),
    WB_TIMEOUT_MS: "20000",
    WB_LOG: pollLog,
    WB_DESKTOP_LOG: desktopLog,
    WB_STATE_FILE: stateFile,
    WB_LOCK_FILE: lockFile,
    WB_TEST_STUB: stub,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let childOut = "";
child.stdout.on("data", (d) => {
  childOut += d;
});
child.stderr.on("data", (d) => {
  childOut += d;
});

const gaps = () => hits.slice(1).map((t, i) => t - hits[i]);
const allSent = () => sent.map((s) => s.body).filter(Boolean);

async function waitFor(label, fn, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

const failures = [];
function check(name, ok, detail) {
  if (ok) {
    console.log(`  PASS ${name}`);
  } else {
    failures.push(`${name}：${detail}`);
    console.log(`  FAIL ${name}：${detail}`);
  }
}

try {
  // 阶段 1：启动后先按基础间隔跑几轮
  await waitFor("基础轮询 4 次", () => hits.length >= 4);
  const earlyGaps = gaps().slice(0, 3);
  check(
    "活跃期按基础间隔轮询",
    earlyGaps.length === 3 && earlyGaps.every((g) => g >= BASE_MS * 0.6 && g <= BASE_MS * 3),
    `间隔 ${earlyGaps.join(" / ")} ms`,
  );

  // 阶段 2：连续空闲后间隔拉长
  await waitFor("空闲拉长", () => gaps().some((g) => g >= IDLE_MS * 0.7), 25_000);
  const longGap = gaps().find((g) => g >= IDLE_MS * 0.7);
  check("空闲后自动拉长间隔", longGap >= IDLE_MS * 0.7, `拉长后间隔约 ${longGap} ms`);

  // 阶段 3：空闲期来任务，取到后恢复基础间隔
  queue.push({
    id: taskId,
    type: "task",
    body: {
      title: "自适应轮询自测任务",
      steps: ["确认收到任务即可"],
      acceptance: "轮询恢复快间隔",
      agent: "workbuddy",
    },
  });
  taskInjectedAt = Date.now();
  await waitFor("任务被取走并回报", () => taskReportAt > 0, 25_000);
  const taskPollIndex = hits.findIndex((t) => t > taskInjectedAt);
  await waitFor("恢复后至少 4 次轮询", () => hits.length >= taskPollIndex + 5, 20_000);

  const recoveredHits = hits.filter((t) => t > taskReportAt);
  const recoveryGaps = recoveredHits.slice(1).map((t, i) => t - recoveredHits[i]);
  const steadyRecovery = recoveryGaps.slice(0, 2);
  check(
    "来任务后恢复基础间隔",
    steadyRecovery.length === 2 && steadyRecovery.every((g) => g >= BASE_MS * 0.5 && g <= BASE_MS * 3),
    `恢复后间隔 ${steadyRecovery.join(" / ")} ms`,
  );

  // 桌面日志必须能看出当前间隔；两次切换的完整记录在 bridge.log 里。
  const log = readFileSync(desktopLog, "utf8");
  const pollOut = readFileSync(pollLog, "utf8");
  check("桌面日志显示当前间隔", /轮询间隔：1 秒（有任务，保持快轮询/.test(log), "没有找到“轮询间隔：1 秒（有任务…”");
  check("轮询日志记录空闲拉长", /轮询间隔：5 秒（已连续空闲.*拉长间隔省 KV）/.test(pollOut), "没有找到拉长记录");
  check("轮询日志记录来活恢复", /轮询间隔：1 秒（收到新消息，恢复快轮询）/.test(pollOut), "没有找到恢复记录");

  // 中继确实收到了任务报告
  check(
    "任务执行并回报",
    allSent().some((b) => b.type === "report" && b.body?.task_id === taskId),
    "中继没有收到该任务 report",
  );
} catch (e) {
  failures.push(`异常：${e.message}`);
  console.log(`  FAIL 异常：${e.message}`);
} finally {
  child.kill();
  await new Promise((resolve) => server.close(resolve));
}

const log = (() => {
  try {
    return readFileSync(desktopLog, "utf8");
  } catch {
    return "";
  }
})();
console.log("\n--- 轮询到达间隔（ms）---");
console.log(gaps().join(", "));
console.log("\n--- 桌面日志中的间隔记录 ---");
console.log(log.split(/\r?\n/).filter((line) => line.includes("轮询间隔")).join("\n") || "（无）");
if (failures.length) {
  console.log("\n--- 轮询进程输出（末尾）---");
  console.log(childOut.slice(-2000));
  rmSync(tmp, { recursive: true, force: true });
  console.error(`\n自适应轮询自测失败，共 ${failures.length} 项：\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
rmSync(tmp, { recursive: true, force: true });
console.log("\n自适应轮询自测全部通过：活跃 1 份间隔、空闲拉长、来活恢复、桌面日志可见。");
