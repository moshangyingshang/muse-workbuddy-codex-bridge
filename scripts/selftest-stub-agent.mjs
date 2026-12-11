#!/usr/bin/env node
// 仅自测用的“假执行方”：不联网、不调模型，模拟执行方按约定干活。
// 由 workbuddy-poll.mjs 在 WB_TEST_STUB 指向本文件时调用，用于稳定验证
// 进度 note、中途提问、答复后恢复这几条链路。
//
// 行为：
//   - 普通任务：发两条 progress，写出两个小文件，汇报完成；
//   - 任务标题/提示含“缺信息演示”或提示里带 [ASK]：发一条 question 后结束；
//   - 恢复轮（提示里有“你的 Muse 的答复：”）：发一条 progress 后完成。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./bridge-lib.mjs";

const prompt = readFileSync(0, "utf8");
const taskId = process.env.WB_CURRENT_TASK_ID || "";
const agent = process.env.WB_CURRENT_AGENT || "workbuddy";
const tool = path.join(PROJECT_ROOT, "scripts", "bridge-note.mjs");

function note(kind, text) {
  execFileSync(process.execPath, [tool, "--task", taskId, "--agent", agent, "--kind", kind, "--text", text], {
    stdio: "ignore",
    env: process.env,
  });
}

const isResume = prompt.includes("你的 Muse 的答复：");
const needAsk = !isResume && (prompt.includes("缺信息演示") || prompt.includes("[ASK]"));

if (needAsk) {
  note("question", "缺少保存目录，请你的 Muse 指定（缺信息演示）");
  console.log("已提问，等待你的 Muse 答复，本轮结束。");
  process.exit(0);
}

if (isResume) {
  note("progress", "已按答复继续，完成剩余步骤");
  console.log("完成：按答复继续并收尾");
  process.exit(0);
}

note("progress", "第 1 步完成：模拟准备环境");
writeFileSync(path.join(process.cwd(), "selftest-step1.txt"), "step1\n", "utf8");
note("progress", "第 2 步完成：模拟产出文件");
writeFileSync(path.join(process.cwd(), "selftest-step2.txt"), "step2\n", "utf8");
console.log("完成：模拟两步小任务");
