// 桥协作层公共小工具：北京时间、桌面日志、任务状态文件。
// 轮询脚本（workbuddy-poll.mjs）和汇报工具（bridge-note.mjs）共用，避免两套逻辑跑偏。
//
// 可用环境变量（测试时可覆盖，生产环境不用设）：
//   WB_DESKTOP_LOG  桌面日志路径，默认 C:\Users\<你>\Desktop\桥任务日志.txt
//   WB_STATE_FILE   协作状态文件，默认 项目根目录/.bridge-state.json
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DESKTOP_DIR = path.join(
  process.env.USERPROFILE || process.env.HOME || process.cwd(),
  "Desktop",
);
// 需求约定：日志固定放桌面这个文件，两个执行方写同一个。
export const DESKTOP_LOG = process.env.WB_DESKTOP_LOG || path.join(DESKTOP_DIR, "桥任务日志.txt");

// 协作状态：pending（等答复的任务）、progress（已汇报的逐步进展）、question（本轮提出的问题）
export const STATE_FILE = process.env.WB_STATE_FILE || path.join(PROJECT_ROOT, ".bridge-state.json");

// 北京时间 YYYY-MM-DD HH:mm:ss（不依赖系统时区）
export function beijingTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

// 往桌面日志追加一行（带北京时间）。写失败不影响主流程，也不打印任何密钥。
export function appendDesktopLog(line) {
  try {
    appendFileSync(DESKTOP_LOG, `[${beijingTime()}] ${line}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

// 新任务开始：清空重写日志，第一行写任务标题、执行方、开始时间（北京时间），再写任务号。
export function resetDesktopLog({ title, agent, taskId }) {
  const header = [
    `任务：${title} ｜ 执行方：${agent} ｜ 开始时间：${beijingTime()}`,
    `任务号：${taskId}`,
    "",
  ].join("\n");
  try {
    writeFileSync(DESKTOP_LOG, header, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function readState() {
  const empty = { pending: {}, progress: {}, question: {} };
  try {
    if (!existsSync(STATE_FILE)) return empty;
    const data = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return {
      pending: data.pending || {},
      progress: data.progress || {},
      question: data.question || {},
    };
  } catch {
    return empty;
  }
}

export function writeState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

// 改状态文件：读-改-写，避免两个进程同时改时丢字段（尽力而为）。
export function updateState(mutator) {
  const state = readState();
  mutator(state);
  writeState(state);
  return state;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}分${s}秒` : `${s}秒`;
}
