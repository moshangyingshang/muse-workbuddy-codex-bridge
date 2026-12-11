#!/usr/bin/env node
// 桥文件通道工具：上传本地文件到中继、按 file_id 下载回来。
//
//   node scripts/bridge-file.mjs upload <本地路径>
//   node scripts/bridge-file.mjs download <file_id> <保存路径>
//
// 配置来源：环境变量 BRIDGE_URL / BRIDGE_TOKEN（和 bridge-note / 轮询脚本同一套），
// 密钥不写进代码、不打印。单文件上限 10MB，中继存 7 天。
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const BRIDGE_URL = (process.env.BRIDGE_URL || "").replace(/\/+$/, "");
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const MAX_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

function usage() {
  console.error(
    [
      "用法：",
      "  node scripts/bridge-file.mjs upload <本地路径>",
      "  node scripts/bridge-file.mjs download <file_id> <保存路径>",
    ].join("\n"),
  );
  process.exit(2);
}

function needConfig() {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    console.error("请先设置环境变量 BRIDGE_URL 和 BRIDGE_TOKEN（和 bridge-note 同一套）");
    process.exit(1);
  }
}

async function upload(localPath) {
  needConfig();
  const abs = path.resolve(localPath);
  const info = await stat(abs).catch(() => null);
  if (!info || !info.isFile()) {
    console.error(`不是可读的普通文件：${localPath}`);
    process.exit(1);
  }
  if (info.size > MAX_BYTES) {
    console.error(`文件超过 10MB 上限（${info.size} 字节），中继会拒绝`);
    process.exit(1);
  }
  const name = path.basename(abs);
  const body = await readFile(abs);
  const type = MIME_BY_EXT[path.extname(abs).toLowerCase()] || "application/octet-stream";

  const res = await fetch(`${BRIDGE_URL}/file/upload`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${BRIDGE_TOKEN}`,
      "content-type": type,
      "x-filename": encodeURIComponent(name),
    },
    body,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`上传失败：HTTP ${res.status} ${text.slice(0, 500)}`);
    process.exit(1);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.error(`上传失败：中继返回的不是 JSON：${text.slice(0, 500)}`);
    process.exit(1);
  }
  console.log(`已上传：${data.filename}（${data.size} 字节）`);
  console.log(`file_id: ${data.file_id}`);
}

async function download(fileId, savePath) {
  needConfig();
  if (!fileId) usage();
  const abs = path.resolve(savePath);
  const res = await fetch(`${BRIDGE_URL}/file/download?id=${encodeURIComponent(fileId)}`, {
    headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`下载失败：HTTP ${res.status} ${text.slice(0, 500)}`);
    process.exit(1);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
  const remoteName = decodeURIComponent(res.headers.get("x-filename") || "");
  console.log(`已下载${remoteName ? `：${remoteName}` : ""}（${bytes.byteLength} 字节）`);
  console.log(`保存路径: ${abs}`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "upload") {
  if (rest.length !== 1) usage();
  await upload(rest[0]);
} else if (cmd === "download") {
  if (rest.length !== 2) usage();
  await download(rest[0], rest[1]);
} else {
  usage();
}
