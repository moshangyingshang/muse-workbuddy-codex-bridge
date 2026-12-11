#!/usr/bin/env node
// 协作逻辑 v1 自测：本地假中继 + 轮询脚本 + 执行方（真实或假执行方）。
// 不连生产中继，不发真实任务给你的 Muse。
//
// 用法：node scripts/selftest-collab.mjs
//   A. 假执行方跑 workbuddy/codex 两步任务：验证桌面日志清空重写、逐步记录、进度 note。
//   B. 假执行方模拟缺信息：验证 question -> waiting_input -> answer -> 继续完成。
//   C. 真实 workbuddy/codex 各跑一个两步小任务：验证真实执行方是否会用 bridge-note。
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DESKTOP_LOG, PROJECT_ROOT } from "./bridge-lib.mjs";

const TOKEN = "selftest-token";
const POLL = path.join(PROJECT_ROOT, "scripts", "workbuddy-poll.mjs");
const STUB = path.join(PROJECT_ROOT, "scripts", "selftest-stub-agent.mjs");
const TMP = mkdtempSync(path.join(os.tmpdir(), "bridge-collab-"));

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${extra ? `  ${extra}` : ""}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 60_000, interval = 200, label = "条件" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

function createRelay() {
  const inbox = { muse: [], workbuddy: [] };
  const autoAnswer = new Map();
  let seq = 0;
  const send = (from, to, type, body) => {
    const id = `${Date.now()}-${String(++seq).padStart(8, "0")}`;
    inbox[to].push({ id, from, to, type, body, ts: new Date().toISOString() });
    return id;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const reply = (code, data) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const auth = req.headers.authorization || "";
    if (!url.pathname.startsWith("/health") && auth !== `Bearer ${TOKEN}`) {
      return reply(401, { ok: false, error: "unauthorized" });
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (url.pathname === "/send" && req.method === "POST") {
        const { from, to, type, body } = JSON.parse(raw || "{}");
        if (!inbox[to]) return reply(400, { ok: false, error: "bad to" });
        send(from, to, type, body);
        if (type === "note" && body?.kind === "question" && autoAnswer.has(body.task_id)) {
          const text = autoAnswer.get(body.task_id);
          autoAnswer.delete(body.task_id);
          setTimeout(
            () => send("muse", "workbuddy", "note", { kind: "answer", task_id: body.task_id, text }),
            500,
          );
        }
        return reply(200, { ok: true });
      }
      if (url.pathname === "/poll") {
        const agent = url.searchParams.get("agent");
        const since = url.searchParams.get("since") || "0";
        const messages = (inbox[agent] || []).filter((m) => m.id > since).sort((a, b) => (a.id < b.id ? -1 : 1));
        return reply(200, { ok: true, messages });
      }
      if (url.pathname === "/ack" && req.method === "POST") {
        const { agent, ids } = JSON.parse(raw || "{}");
        for (const id of ids) {
          const i = (inbox[agent] || []).findIndex((m) => m.id === id);
          if (i >= 0) inbox[agent].splice(i, 1);
        }
        return reply(200, { ok: true, acked: ids.length });
      }
      return reply(404, { ok: false });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        inbox,
        autoAnswer,
        send,
        port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const polls = [];
function startPoll(relay, extraEnv = {}, tag = "poll") {
  const env = {
    ...process.env,
    BRIDGE_URL: `http://127.0.0.1:${relay.port}`,
    BRIDGE_TOKEN: TOKEN,
    WB_POLL_MS: "250",
    WB_TIMEOUT_MS: "300000",
    WB_LOG: path.join(TMP, `${tag}.log`),
    WB_STATE_FILE: path.join(TMP, `${tag}-state.json`),
    WB_LOCK_FILE: path.join(TMP, `${tag}.lock`),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [POLL], { cwd: PROJECT_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  polls.push(child);
  return { child, env, output: () => out };
}

function stopPoll(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("close", () =>
        resolve(),
      );
    } else {
      child.kill("SIGKILL");
      resolve();
    }
  });
}

const readLog = () => (existsSync(DESKTOP_LOG) ? readFileSync(DESKTOP_LOG, "utf8") : "");
const reports = (relay, taskId) =>
  relay.inbox.muse.filter((m) => m.type === "report" && m.body?.task_id === taskId);
const notes = (relay, taskId, kind) =>
  relay.inbox.muse.filter(
    (m) => m.type === "note" && m.body?.task_id === taskId && (!kind || m.body?.kind === kind),
  );

async function runStubScenario() {
  console.log("\n=== A. 假执行方：workbuddy / codex 两步任务 ===");
  const relay = await createRelay();
  const poll = startPoll(relay, { WB_TEST_STUB: STUB }, "stub");
  await sleep(400);

  for (const agent of ["workbuddy", "codex"]) {
    const title = `自测A-${agent}-两步`;
    const taskId = relay.send("muse", "workbuddy", "task", {
      title,
      agent,
      steps: ["第 1 步准备环境", "第 2 步产出文件"],
      cwd: TMP,
      acceptance: "两个文件存在",
    });
    await waitFor(() => reports(relay, taskId).some((r) => r.body.status !== "waiting_input"), {
      label: `${agent} 报告`,
    });
    const log = readLog();
    const firstLine = log.split(/\r?\n/)[0] || "";
    check(
      `A ${agent} 日志首行含标题/执行方/开始时间`,
      firstLine.includes(`任务：${title}`) &&
        firstLine.includes(`执行方：${agent}`) &&
        /开始时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(firstLine),
      JSON.stringify(firstLine),
    );
    check(`A ${agent} 日志写执行方`, log.includes(`执行方：${agent}`));
    check(`A ${agent} 日志写开始时间`, /开始时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(log));
    check(`A ${agent} 日志有两条逐步记录`, (log.match(new RegExp(`进度（${agent}）`, "g")) || []).length >= 2);
    const progress = notes(relay, taskId, "progress");
    check(`A ${agent} 接单 working note`, progress.some((n) => n.body.status === "working" && n.body.agent === agent));
    check(`A ${agent} 逐步 progress note`, progress.filter((n) => n.body.text?.includes("第")).length >= 2);
    check(`A ${agent} 结束兜底 progress`, progress.some((n) => ["finished", "failed"].includes(n.body.status)));
    const r = reports(relay, taskId)[0];
    check(
      `A ${agent} report 格式完整`,
      r &&
        typeof r.body.status === "string" &&
        typeof r.body.summary === "string" &&
        Array.isArray(r.body.files_changed) &&
        Array.isArray(r.body.errors),
    );
    check(`A ${agent} report 完成`, r?.body.status === "done", r?.body.status);
  }

  await stopPoll(poll.child);
  await relay.close();
}

async function runQuestionScenario() {
  console.log("\n=== B. 假执行方：提问 -> waiting_input -> answer -> 继续完成 ===");
  const relay = await createRelay();
  const poll = startPoll(relay, { WB_TEST_STUB: STUB }, "question");
  await sleep(400);

  const title = "缺信息演示-提问流程";
  const taskId = relay.send("muse", "workbuddy", "task", {
    title,
    agent: "codex",
    steps: ["整理结果并保存"],
    cwd: TMP,
    acceptance: "文件保存到你的 Muse 指定目录",
  });
  relay.autoAnswer.set(taskId, "保存到桌面\\自测输出 目录");

  await waitFor(() => reports(relay, taskId).some((r) => r.body.status === "waiting_input"), {
    label: "waiting_input 报告",
  });
  const waiting = reports(relay, taskId).find((r) => r.body.status === "waiting_input");
  check("B 收到 waiting_input", !!waiting);
  check("B summary 写清问题", waiting?.body.summary.includes("缺少保存目录"));
  check("B 提问 note 已发", notes(relay, taskId, "question").length === 1);
  let log = readLog();
  check("B 日志记录暂停等待", log.includes("暂停等待答复（codex）"));
  check("B 关单前没有完成报告", !reports(relay, taskId).some((r) => r.body.status === "done"));
  check(
    "B 等待期间原任务没有重复执行",
    (notes(relay, taskId, "progress").filter((n) => n.body.text?.startsWith("已接单")).length || 0) === 1,
  );

  await waitFor(() => reports(relay, taskId).some((r) => r.body.status === "done"), {
    timeout: 60_000,
    label: "答复后完成",
  });
  log = readLog();
  check("B 收到答复后完成", reports(relay, taskId).some((r) => r.body.status === "done"));
  check("B 日志记录收到答复", log.includes("收到你的 Muse 答复（codex）"));
  check("B 日志记录从断点继续", log.includes("从断点继续执行"));
  check(
    "B 恢复后发了继续进度",
    notes(relay, taskId, "progress").some((n) => n.body.text?.includes("已按答复继续")),
  );
  check("B 没有 second waiting", reports(relay, taskId).filter((r) => r.body.status === "waiting_input").length === 1);

  await stopPoll(poll.child);
  await relay.close();
}

async function runRealScenario() {
  console.log("\n=== C. 真实执行方：workbuddy / codex 各一个两步小任务 ===");
  const relay = await createRelay();
  const poll = startPoll(relay, {}, "real");
  await sleep(400);
  const result = {};

  for (const agent of ["workbuddy", "codex"]) {
    const title = `自测C-${agent}-真实两步`;
    const tag = agent === "codex" ? "codex" : "wb";
    const cwd = mkdtempSync(path.join(TMP, `real-${tag}-`));
    const taskId = relay.send("muse", "workbuddy", "task", {
      title,
      agent,
      steps: [
        `先运行 bridge-note 汇报“第 1 步已开始”，然后在当前目录创建文件 real-${tag}-1.txt，内容 ok。`,
        `再运行 bridge-note 汇报“第 2 步已完成”，然后在当前目录创建文件 real-${tag}-2.txt，内容 ok。`,
      ],
      cwd,
      acceptance: `real-${tag}-1.txt 和 real-${tag}-2.txt 都存在`,
    });
    try {
      await waitFor(() => reports(relay, taskId).some((r) => r.body.status !== "waiting_input"), {
        timeout: 300_000,
        interval: 500,
        label: `${agent} 真实任务报告`,
      });
    } catch (e) {
      console.log(`  ! ${agent} 真实任务超时：${e.message}`);
    }
    const rs = reports(relay, taskId);
    const r = rs.find((x) => x.body.status !== "waiting_input");
    const progress = notes(relay, taskId, "progress");
    const stepNotes = progress.filter((n) => !n.body.text?.startsWith("已接单") && !["finished", "failed"].includes(n.body.status));
    const log = readLog();
    result[agent] = {
      report: r?.body.status || "none",
      stepNotes: stepNotes.length,
      logProgressLines: (log.match(new RegExp(`进度（${agent}）`, "g")) || []).length,
    };
    check(`C ${agent} 有 report（格式完整）`, !!r && typeof r.body.summary === "string" && Array.isArray(r.body.errors));
    check(`C ${agent} report 完成`, r?.body.status === "done", r?.body.status || "none");
    check(`C ${agent} 桌面日志写的是这一单`, log.includes(`任务：${title}`) && log.includes(`执行方：${agent}`));
    console.log(
      `  · ${agent}：report=${result[agent].report}，逐步 progress note=${result[agent].stepNotes} 条，日志进度行=${result[agent].logProgressLines} 行`,
    );
  }

  await stopPoll(poll.child);
  await relay.close();
  return result;
}

async function main() {
  console.log(`桌面日志：${DESKTOP_LOG}`);
  const backup = readLog();
  if (backup) console.log(`（原日志 ${backup.length} 字符，自测会按约定清空重写）`);

  await runStubScenario();
  await runQuestionScenario();
  const real = await runRealScenario();

  console.log(`\n真实执行方逐步进度支持：workbuddy ${real.workbuddy?.stepNotes ?? 0} 条，codex ${real.codex?.stepNotes ?? 0} 条`);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const p of polls) await stopPoll(p);
    try {
      rmSync(TMP, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
