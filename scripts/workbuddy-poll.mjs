#!/usr/bin/env node
// WorkBuddy 本地侧轮询脚本：自适应 poll 中继（活跃 1 分钟、空闲 5 分钟），
// 拿到 task 就调 codebuddy / Codex 执行，执行完把 report 发回中继。
// 任务绝不静默丢失：失败也发 report、也写日志。
//
// 省电逻辑：刚有消息/任务活动时按基础间隔（默认 1 分钟）轮询；连续空闲超过
// 10 分钟后拉长到 5 分钟一次；一旦取到新消息或任务，立即恢复 1 分钟。
// 当前生效间隔会写进桌面日志，你一眼能看到。
//
// 协作逻辑 v1（对 workbuddy 和 codex 一视同仁）：
//   - 接单即回 note(kind=progress, status=working)，让你的 Muse 知道活被接了；
//   - 每单开始先清空桌面日志 桥任务日志.txt，写标题/执行方/开始时间，之后逐步追加；
//   - 执行方只在关键节点（接单、每完成一个大步、卡住提问、完成）用
//     scripts/bridge-note.mjs 发 note(kind=progress) 并写日志，小步骤合并，减少 KV 写入；
//   - 缺信息时执行方发 note(kind=question) 并结束本轮，report 标 status=waiting_input；
//   - 你的 Muse 回 note(kind=answer, task_id=...) 后重新调起同一执行方继续，等待期间不重复执行。
//
// 环境变量（只读这两个，外加可选项）：
//   BRIDGE_URL      中继 Worker 地址，例如 https://muse-workbuddy-bridge.<你的子域名>.workers.dev
//   BRIDGE_TOKEN    共享密钥（和 Worker 上设的 BRIDGE_TOKEN 相同）
//   WB_POLL_MS      活跃轮询间隔毫秒，默认 60000（1 分钟）
//   WB_IDLE_POLL_MS 空闲轮询间隔毫秒，默认 300000（5 分钟）
//   WB_IDLE_AFTER_MS 连续空闲多久后拉长间隔，默认 600000（10 分钟）
//   WB_TIMEOUT_MS   单个任务超时毫秒，默认 600000（10 分钟）
//   WB_LOG          轮询自身日志文件路径，默认 ./bridge.log
//   WB_MODEL        覆盖 codebuddy 模型
//   WB_CODEX        覆盖 Codex 启动器路径
//   WB_TEST_STUB    仅自测用：用指定 node 脚本代替真实执行方
//
// 用法：node scripts/workbuddy-poll.mjs
// 长期跑：Windows 用任务计划程序每分钟跑一次，或直接常驻；macOS/Linux 用 cron 或 systemd。
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  appendDesktopLog,
  beijingTime,
  DESKTOP_LOG,
  formatDuration,
  PROJECT_ROOT,
  readState,
  resetDesktopLog,
  updateState,
} from "./bridge-lib.mjs";

const BRIDGE_URL = process.env.BRIDGE_URL || "";
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const POLL_INTERVAL_MS = Number(process.env.WB_POLL_MS || 60_000);
const IDLE_POLL_MS = Math.max(
  POLL_INTERVAL_MS,
  Number(process.env.WB_IDLE_POLL_MS || 300_000),
);
const IDLE_AFTER_MS = Number(process.env.WB_IDLE_AFTER_MS || 600_000);
const TIMEOUT_MS = Number(process.env.WB_TIMEOUT_MS || 600_000);
const LOG_FILE = process.env.WB_LOG || "./bridge.log";
// 账号默认模型可能是坏的（实测 hy4-preview 报 service info not found），
// 用 WB_MODEL 覆盖，默认给一个实测可用的。
const MODEL = process.env.WB_MODEL || "deepseek-v4.1-flash";

// 单实例锁：避免双击两次 / 后台还留着一个时又起一个，导致同一任务被执行两遍
const LOCK_FILE = process.env.WB_LOCK_FILE || path.join(process.cwd(), ".poll.lock");
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
try {
  const running = Number(readFileSync(LOCK_FILE, "utf8").trim());
  if (running && running !== process.pid && pidAlive(running)) {
    console.error(`已经有一个轮询实例在跑（pid ${running}），本次退出。`);
    process.exit(1);
  }
} catch {
  // 没有锁文件，正常启动
}
writeFileSync(LOCK_FILE, String(process.pid));
const releaseLock = () => {
  try {
    if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) unlinkSync(LOCK_FILE);
  } catch {
    // ignore
  }
};
process.on("exit", releaseLock);
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
  process.on(sig, () => {
    releaseLock();
    process.exit(0);
  });
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // 日志写不进也不影响主流程
  }
}

async function api(pathname, { method = "GET", body } = {}) {
  const res = await fetch(`${BRIDGE_URL}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${pathname}`);
  return res.json();
}

// 给你的 Muse 发一条 note。进度/提问都走这里，body.kind 区分，带 task_id。
async function sendNote({ kind, taskId, agent, status, text }) {
  try {
    await api("/send", {
      method: "POST",
      body: {
        from: "workbuddy",
        to: "muse",
        type: "note",
        body: {
          kind,
          task_id: taskId,
          agent,
          ...(status ? { status } : {}),
          text,
          ts: new Date().toISOString(),
        },
      },
    });
    return true;
  } catch (e) {
    log(`note 发送失败（task=${taskId}, kind=${kind}）：${e.message}`);
    return false;
  }
}

// Windows 上 npm 全局装的是 codebuddy.cmd 包装脚本：直接 spawn 会 ENOENT，
// 走 shell 又会让 cmd.exe 抢走 stdin（把任务正文当命令执行）。正解是找到真正的
// node 入口，用当前 node 直接跑。
const IS_WIN = process.platform === "win32";

function resolveCodebuddyArgv() {
  if (process.env.WB_CODEBUDDY) {
    return { cmd: process.env.WB_CODEBUDDY, args: [], isNode: false };
  }
  if (!IS_WIN) return { cmd: "codebuddy", args: [], isNode: false };

  const rel = path.join("node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
  const candidates = [
    path.join(path.dirname(process.execPath), rel),
    path.join(path.dirname(process.execPath), "..", "lib", rel),
  ];
  // 兜底：从 codebuddy.cmd 的位置反推（PATH 里没有 where 时就跳过）
  try {
    const found = execFileSync("where", ["codebuddy.cmd"], { encoding: "utf8" })
      .split(/\r?\n/)[0]
      .trim();
    if (found) candidates.push(path.join(path.dirname(found), rel));
  } catch {
    // ignore
  }
  for (const p of candidates) {
    if (existsSync(p)) {
      return { cmd: process.execPath, args: [p], isNode: true };
    }
  }
  return { cmd: "codebuddy.cmd", args: [], isNode: false, shell: true };
}

const CB = resolveCodebuddyArgv();
const HANDLED = new Set(); // 已处理过的 task id，防止 ack 延迟导致重复执行

// ---- 自适应轮询 ----
// 只有“取到消息”或“任务处理完”才算活动；poll 失败不算活动，避免网络抖动
// 反复重置空闲计时。间隔变化写 bridge.log 和桌面日志，桌面能直接看到当前值。
let lastActivityAt = Date.now();
let currentInterval = POLL_INTERVAL_MS;

function formatInterval(ms) {
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))} 秒`;
  return `${Math.round(ms / 60_000)} 分钟`;
}

function formatIdle(ms) {
  return ms < 60_000 ? `${Number((ms / 1000).toFixed(1))} 秒` : `${Math.round(ms / 60_000)} 分钟`;
}

function syncInterval(activeReason = "") {
  const idleFor = Date.now() - lastActivityAt;
  const target = idleFor >= IDLE_AFTER_MS ? IDLE_POLL_MS : POLL_INTERVAL_MS;
  if (target === currentInterval) return currentInterval;
  currentInterval = target;
  const reason =
    target === IDLE_POLL_MS
      ? `已连续空闲 ${formatIdle(idleFor)}，拉长间隔省 KV`
      : activeReason || "有任务活动，恢复快轮询";
  const line = `轮询间隔：${formatInterval(target)}（${reason}）`;
  log(line);
  appendDesktopLog(line);
  return currentInterval;
}

function noteActivity() {
  lastActivityAt = Date.now();
}

// agent=codex 的任务交给你电脑上的 Codex CLI（DeepSeek 后端）。
// 原厂启动器 ~/.codex-cli/codex.cmd 自己会找最新的 codex.exe、把 CODEX_HOME 指到
// ~/.codex、并从 deepseek.key 取密钥，这里直接用它，别绕过它去手拼参数。
const CODEX_CMD =
  process.env.WB_CODEX || path.join(process.env.USERPROFILE || "", ".codex-cli", "codex.cmd");

// 仅自测：用脚本模拟执行方，验证进度/提问链路不依赖模型。
const TEST_STUB = process.env.WB_TEST_STUB || "";

function killTree(child, viaShell) {
  if (IS_WIN && viaShell) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    child.kill("SIGKILL");
  }
}

// `codex exec` 是非交互入口：prompt 走 stdin（最后一个 `-`），
// 进度日志走 stderr，最后一条回复走 stdout，退出码 0 才算跑完。
function runCodex(prompt, cwd) {
  return new Promise((resolve) => {
    const child = spawn(
      CODEX_CMD,
      ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-"],
      {
        cwd,
        shell: IS_WIN,
        windowsHide: true,
        timeout: TIMEOUT_MS,
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const timer = setTimeout(() => killTree(child, true), TIMEOUT_MS);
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

// 调官方 codebuddy CLI：prompt 走 stdin，和 WorkBuddy 桌面端同一套引擎
function runCodebuddy(prompt, cwd) {
  return new Promise((resolve) => {
    const child = spawn(
      CB.cmd,
      [...CB.args, "-p", "--dangerously-skip-permissions", "--model", MODEL],
      {
        cwd,
        shell: !!CB.shell,
        windowsHide: true,
        timeout: TIMEOUT_MS,
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const timer = setTimeout(() => killTree(child, !!CB.shell), TIMEOUT_MS);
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

function runStub(prompt, cwd, taskId, agent) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TEST_STUB], {
      cwd,
      windowsHide: true,
      timeout: TIMEOUT_MS,
      env: {
        ...process.env,
        WB_CURRENT_TASK_ID: taskId,
        WB_CURRENT_AGENT: agent,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const timer = setTimeout(() => killTree(child, false), TIMEOUT_MS);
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

function runAgent({ useCodex, who, prompt, cwd, taskId }) {
  if (TEST_STUB) return runStub(prompt, cwd, taskId, who);
  return useCodex ? runCodex(prompt, cwd) : runCodebuddy(prompt, cwd);
}

// 执行方共用的一段约定：进度工具、桌面日志、缺信息就问、不猜。
function collabInstructions(taskId, who) {
  const node = process.execPath.replace(/\\/g, "/");
  const tool = path.join(PROJECT_ROOT, "scripts", "bridge-note.mjs").replace(/\\/g, "/");
  const fileTool = path.join(PROJECT_ROOT, "scripts", "bridge-file.mjs").replace(/\\/g, "/");
  const logPath = DESKTOP_LOG.replace(/\\/g, "/");
  return [
    "协作约定（必须遵守）：",
    `- 任务号：${taskId}；执行方：${who}。`,
    "- 进度只在关键节点汇报，不要逐步刷屏：接单、每完成一个大步、卡住提问、最终完成各报一次；小步骤合并成一条，减少 KV 写入。",
    "- 汇报时运行下面的工具，把一句话进展发回你的 Muse，同时它会写桌面日志：",
    `    "${node}" "${tool}" --task ${taskId} --agent ${who} --kind progress --text "这一步做了什么"`,
    `  桌面日志文件：${logPath}（每单开始时已由轮询脚本清空重写，你只需追加，不要自己清空）。`,
    "- 需要给你的 Muse 看图片/文件时：先用文件通道上传，把返回的 file_id 写进 report：",
    `    "${node}" "${fileTool}" upload <本地路径>`,
    "- 任务 body 里带 file_id 时：先下载到本地再处理：",
    `    "${node}" "${fileTool}" download <file_id> <保存路径>`,
    "- 如果信息不足、需要你的 Muse 或你拍板：不要猜。运行同一个工具，把 --kind progress 换成 --kind question，--text 写清你要问什么；然后结束本轮，不要再往下做，等答复。",
    "- 任何情况下都不要在消息、日志、文件里写密钥、token。",
  ].join("\n");
}

function buildTaskPrompt(task, msgId, who) {
  return [
    `任务：${task.title || msgId}`,
    `任务号：${msgId}`,
    `执行方：${who}`,
    ...(task.steps || []).map((s, i) => `${i + 1}. ${s}`),
    task.acceptance ? `验收标准：${task.acceptance}` : "",
    "",
    collabInstructions(msgId, who),
    "",
    "完成后请用简短中文汇报：做了什么、改了哪些文件、有没有报错。",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function buildResumePrompt({ task, taskId, who, progress, question, answer }) {
  const done = progress.length
    ? progress.map((line, i) => `  ${i + 1}) ${line}`).join("\n")
    : "  （没有收到逐步记录，按原任务从头核对，但不要重复已完成的工作）";
  return [
    `继续任务：${task.title || taskId}`,
    `任务号：${taskId}`,
    `执行方：${who}`,
    "原任务步骤：",
    ...(task.steps || []).map((s, i) => `${i + 1}. ${s}`),
    task.acceptance ? `验收标准：${task.acceptance}` : "",
    "",
    "已完成情况（你上一轮自己汇报的）：",
    done,
    "",
    `你上一轮提出的问题：${question}`,
    `你的 Muse 的答复：${answer}`,
    "",
    "请带着这个答复从断点继续，不要重复已完成的步骤，也不要再问同一个问题。",
    "",
    collabInstructions(taskId, who),
    "",
    "完成后请用简短中文汇报：做了什么、改了哪些文件、有没有报错。",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

// 统一收尾：判定成败、发 report、发兜底进度、清理该任务的协作状态。
async function finishAndReport({ msgId, title, who, task, useCodex, result, startedAt }) {
  const combined = `${result.out}\n${result.err}`;
  // codebuddy CLI 有些失败退出码仍是 0（未登录、模型不可用），
  // 只按退出码判断会把没干活的当成 done，这里按输出识别。
  const authFail = /Authentication required|not authenticated|请先登录/i.test(combined);
  const modelFail = /service info not found|Please use --model|model .* not (found|supported)/i.test(
    combined,
  );
  // 注意：不能只匹配行首的 4xx/5xx 数字——codex 末尾会打印 "tokens used\n550"，
  // 会把正常完成误判成接口报错。要求数字后跟同一行的文字，或明确带 HTTP 前缀。
  const apiFail =
    /API Error|rate limit|too many requests/i.test(combined) ||
    /(^|\n)[ \t]*(?:HTTP[ /]?)?[45]\d\d[ \t]+[A-Za-z]/.test(combined);
  const emptyOut = !result.out.trim();
  const ok = result.code === 0 && !authFail && !modelFail && !apiFail && !emptyOut;
  const detail = (result.out || result.err || "").slice(-2000);
  const failReason = authFail
    ? useCodex
      ? "codex 鉴权失败，请在终端跑一次 codex login 检查登录态"
      : "codebuddy 未登录，请先执行桌面 Muse-Bridge-Login.cmd 完成 /login"
    : modelFail
      ? useCodex
        ? "codex 模型不可用，检查 ~/.codex/config.toml 里的 model / model_provider"
        : `模型不可用（当前 ${MODEL}），可用 WB_MODEL 环境变量换一个，如 deepseek-v4.1-flash / glm-5.3`
      : apiFail
        ? `${who} 调用模型接口报错（4xx/5xx、限流）`
        : emptyOut
          ? `${who} 没有任何输出，疑似启动失败`
          : result.err.slice(-1000) || `${who} 退出码 ${result.code}`;

  const state = readState();
  const steps = state.progress[msgId]?.length || 0;
  // 兜底说明：执行方没调进度工具时，report 里明确写出来，不让你的 Muse 误以为有逐步进度。
  const progressLine = steps
    ? `[进度] 收到 ${steps} 条逐步进展，见桌面日志。`
    : `[进度] 未收到逐步进展，仅起止兜底（${who} 这一单没调 bridge-note）。`;

  const report = {
    status: ok ? "done" : "failed",
    summary:
      (ok ? "完成：" : "失败：") +
      title +
      `\n${progressLine}` +
      (detail ? `\n${detail}` : ""),
    files_changed: [],
    errors: ok ? [] : [failReason],
    task_id: msgId,
  };
  await api("/send", {
    method: "POST",
    body: { from: "workbuddy", to: "muse", type: "report", body: report },
  });

  const secs = formatDuration(Date.now() - startedAt);
  await sendNote({
    kind: "progress",
    taskId: msgId,
    agent: who,
    status: ok ? "finished" : "failed",
    text: `${ok ? "完成" : "失败"}，总耗时 ${secs}；${steps ? `共 ${steps} 条逐步进展` : "该执行方未逐步汇报，仅起止兜底"}`,
  });
  appendDesktopLog(`${ok ? "完成" : "失败"}（${who}）：总耗时 ${secs}，${steps} 条逐步进展`);
  updateState((s) => {
    delete s.pending[msgId];
    delete s.progress[msgId];
    delete s.question[msgId];
  });
  log(`任务 ${msgId} 已汇报：${report.status}`);
  return { ok, report, steps };
}

async function handleTask(msg) {
  const task = msg.body || {};
  const title = task.title || msg.id;
  const cwd = task.cwd || process.cwd();
  // 路由：task.body.agent 为 codex 时交给 Codex，其余（缺省 / workbuddy）保持原样走 codebuddy
  const agent = String(task.agent || "workbuddy").toLowerCase();
  const useCodex = agent === "codex";
  const who = useCodex ? "codex" : "workbuddy";
  const startedAt = Date.now();

  // 新任务：清空重写桌面日志，让你一眼看到这一单。
  resetDesktopLog({ title, agent: who, taskId: msg.id });
  appendDesktopLog(`轮询间隔：${formatInterval(currentInterval)}（有任务，保持快轮询，空闲 ${formatInterval(IDLE_AFTER_MS)}后自动拉长）`);
  appendDesktopLog(`轮询脚本已接单，开始执行（${who}）`);
  updateState((s) => {
    delete s.progress[msg.id];
    delete s.question[msg.id];
    delete s.pending[msg.id];
  });
  // 接单即回报，让你的 Muse 知道活被接了。
  await sendNote({
    kind: "progress",
    taskId: msg.id,
    agent: who,
    status: "working",
    text: `已接单，开始执行（${who}）`,
  });
  log(`执行任务 ${msg.id}：${title}（agent=${agent}，cwd=${cwd}）`);

  const prompt = buildTaskPrompt(task, msg.id, who);
  const result = await runAgent({ useCodex, who, prompt, cwd, taskId: msg.id });

  // 执行方用 bridge-note 发过 question 的话，这里能读到；再兜底识别输出里的标记。
  const state = readState();
  const marker = result.out.match(/\[\[BRIDGE_QUESTION:([\s\S]+?)\]\]/);
  const question = (state.question[msg.id] || marker?.[1] || "").trim();

  if (question) {
    // 中途提问：存下断点，回 waiting_input，等你的 Muse 答复，绝不猜。
    const progress = state.progress[msg.id] || [];
    updateState((s) => {
      s.pending[msg.id] = {
        task,
        agent,
        who,
        question,
        progress: progress.slice(),
        startedAt,
        resumed: false,
      };
      delete s.question[msg.id];
    });
    const report = {
      status: "waiting_input",
      summary: `等待你的 Muse 答复：${question}`,
      files_changed: [],
      errors: [],
      task_id: msg.id,
    };
    await api("/send", {
      method: "POST",
      body: { from: "workbuddy", to: "muse", type: "report", body: report },
    });
    await sendNote({
      kind: "progress",
      taskId: msg.id,
      agent: who,
      status: "input-required",
      text: `任务暂停，等待答复：${question}`,
    });
    appendDesktopLog(`暂停等待答复（${who}）：${question}`);
    log(`任务 ${msg.id} 等待输入：${question}`);
    return;
  }

  await finishAndReport({ msgId: msg.id, title, who, task, useCodex, result, startedAt });
}

async function handleResume(pending, answerMsg) {
  const { task, agent, who, question, startedAt } = pending;
  const taskId = answerMsg.body?.task_id;
  const answer =
    answerMsg.body?.text || answerMsg.body?.answer || JSON.stringify(answerMsg.body || {});
  const useCodex = agent === "codex";
  const resumeAt = Date.now();

  // 标记已恢复，防止重复答复把同一个任务跑两遍
  updateState((s) => {
    if (s.pending[taskId]) s.pending[taskId].resumed = true;
    delete s.question[taskId];
  });
  appendDesktopLog(`收到你的 Muse 答复（${who}）：${answer}`);
  appendDesktopLog(`从断点继续执行（${who}）`);
  await sendNote({
    kind: "progress",
    taskId,
    agent: who,
    status: "working",
    text: "收到答复，继续执行",
  });
  log(`任务 ${taskId} 收到答复，继续执行（agent=${agent}）`);

  const state = readState();
  const progress = state.progress[taskId] || pending.progress || [];
  const prompt = buildResumePrompt({ task, taskId, who, progress, question, answer });
  const result = await runAgent({ useCodex, who, prompt, cwd: task.cwd || process.cwd(), taskId });

  const after = readState();
  const marker = result.out.match(/\[\[BRIDGE_QUESTION:([\s\S]+?)\]\]/);
  const nextQuestion = (after.question[taskId] || marker?.[1] || "").trim();
  if (nextQuestion) {
    // 又缺信息：再存一次断点，继续等，不猜。
    updateState((s) => {
      s.pending[taskId] = {
        task,
        agent,
        who,
        question: nextQuestion,
        progress: (s.progress[taskId] || []).slice(),
        startedAt,
        resumed: false,
      };
      delete s.question[taskId];
    });
    const report = {
      status: "waiting_input",
      summary: `等待你的 Muse 答复：${nextQuestion}`,
      files_changed: [],
      errors: [],
      task_id: taskId,
    };
    await api("/send", {
      method: "POST",
      body: { from: "workbuddy", to: "muse", type: "report", body: report },
    });
    await sendNote({
      kind: "progress",
      taskId,
      agent: who,
      status: "input-required",
      text: `任务暂停，等待答复：${nextQuestion}`,
    });
    appendDesktopLog(`暂停等待答复（${who}）：${nextQuestion}`);
    log(`任务 ${taskId} 再次等待输入：${nextQuestion}`);
    return;
  }

  await finishAndReport({
    msgId: taskId,
    title: task.title || taskId,
    who,
    task,
    useCodex,
    result,
    startedAt: startedAt || resumeAt,
  });
}

async function tick() {
  try {
    const data = await api("/poll?agent=workbuddy");
    const messages = data.messages || [];
    if (messages.length) {
      // 取到任何消息都算活动：空闲期一有活就立刻恢复快轮询。
      noteActivity();
      syncInterval("收到新消息，恢复快轮询");
    }
    for (const msg of messages) {
      if (msg.type !== "task") {
        const body = msg.body || {};
        // 你的 Muse 的答复：找到对应断点就继续，找不到只确认，不重复执行原任务。
        if (msg.type === "note" && body.kind === "answer" && body.task_id) {
          const pending = readState().pending[body.task_id];
          if (pending && !pending.resumed) {
            try {
              await handleResume(pending, msg);
            } catch (e) {
              log(`任务 ${body.task_id} 恢复执行异常：${e.message}`);
            }
            noteActivity();
          } else {
            log(`收到答复 ${body.task_id}，但没有待恢复任务，直接确认`);
          }
        }
        await api("/ack", { method: "POST", body: { agent: "workbuddy", ids: [msg.id] } });
        continue;
      }
      // ack 有延迟（KV 最终一致性），同一条 task 会重复出现：处理过的不再执行，只补 ack
      if (HANDLED.has(msg.id)) {
        log(`跳过重复投递的 ${msg.id}`);
        await api("/ack", { method: "POST", body: { agent: "workbuddy", ids: [msg.id] } });
        continue;
      }
      HANDLED.add(msg.id);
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
      // 任务处理完也算活动，空闲计时从这里重新开始。
      noteActivity();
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

log(
  `workbuddy-poll 启动，活跃轮询 ${formatInterval(POLL_INTERVAL_MS)}、连续空闲 ${formatInterval(IDLE_AFTER_MS)} 后拉长到 ${formatInterval(IDLE_POLL_MS)}（桌面日志：${DESKTOP_LOG}，北京时间 ${beijingTime()}）`,
);
appendDesktopLog(
  `轮询间隔：${formatInterval(currentInterval)}（启动；连续空闲 ${formatInterval(IDLE_AFTER_MS)} 后自动拉长到 ${formatInterval(IDLE_POLL_MS)}）`,
);

async function pollLoop() {
  await tick();
  syncInterval();
  setTimeout(pollLoop, currentInterval);
}
await pollLoop();
