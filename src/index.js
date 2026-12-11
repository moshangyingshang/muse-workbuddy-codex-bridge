// muse-workbuddy-bridge relay
// Cloudflare Workers + KV 中继：云端 Muse 和本地 WorkBuddy 互相发消息。
// 两个收件箱：muse / workbuddy。消息体就是 JSON 文本，不搞复杂协议。
//
// 接口：
//   GET  /health                         健康检查（不需要鉴权）
//   POST /send   {from, to, type, body}  发一条消息
//   GET  /poll?agent=<name>&since=<id>   拉取发给自己的新消息
//   POST /ack    {agent, ids:[...]}      确认已读（已确认的消息会被删除）
//   POST /file/upload                    文件二进制上传（X-Filename 头带 URL 编码文件名）
//   GET  /file/download?id=<file_id>     下载文件二进制，响应头带文件名

const AGENTS = ["muse", "workbuddy"];
const TYPES = ["task", "report", "note"];
const TTL_SECONDS = 7 * 24 * 3600; // 7 天过期
const MAX_PER_INBOX = 100;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 单文件 10MB 上限

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function checkAuth(request, env) {
  const token = env.BRIDGE_TOKEN;
  if (!token) {
    return { ok: false, status: 500, error: "BRIDGE_TOKEN not configured" };
  }
  const header = request.headers.get("authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (supplied !== token) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

// id = 13 位毫秒时间戳 + 随机后缀，字典序即时间序，since 过滤直接用字符串比较
function newId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function msgKey(to, id) {
  return `msg:${to}:${id}`;
}

function fileKey(id) {
  return `file:${id}`;
}

function fileMetaKey(id) {
  return `file:meta:${id}`;
}

// Content-Disposition 里的 ASCII 兜底名：非 ASCII / 引号 / 反斜杠都换成下划线
function asciiFilename(name) {
  return name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
}

// 超过 100 条时删掉最旧的（key 字典序排列，最旧的在前）
async function trimInbox(env, to) {
  const listed = await env.BRIDGE_KV.list({ prefix: `msg:${to}:` });
  if (listed.keys.length <= MAX_PER_INBOX) return;
  const excess = listed.keys.length - MAX_PER_INBOX;
  for (let i = 0; i < excess; i++) {
    await env.BRIDGE_KV.delete(listed.keys[i].name);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/health") {
      return json({
        ok: true,
        service: "muse-workbuddy-bridge",
        time: new Date().toISOString(),
      });
    }

    const auth = checkAuth(request, env);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

    // 文件通道：请求体是原始二进制，文件名走 X-Filename（URL 编码）。
    // KV 里存两份：file:<id> 放字节，file:meta:<id> 放文件名/类型/大小，都 7 天过期。
    if (request.method === "POST" && path === "/file/upload") {
      const rawName = (request.headers.get("x-filename") || "").trim();
      if (!rawName) {
        return json({ ok: false, error: "X-Filename header is required" }, 400);
      }
      let filename = rawName;
      try {
        filename = decodeURIComponent(rawName);
      } catch {
        // 非法 URL 编码就按原样用
      }
      const declared = Number(request.headers.get("content-length") || 0);
      if (declared > MAX_FILE_BYTES) {
        return json({ ok: false, error: "file too large: max 10MB" }, 413);
      }
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > MAX_FILE_BYTES) {
        return json({ ok: false, error: "file too large: max 10MB" }, 413);
      }
      if (bytes.byteLength === 0) {
        return json({ ok: false, error: "empty file" }, 400);
      }
      const id = newId();
      const meta = {
        file_id: id,
        filename,
        content_type: request.headers.get("content-type") || "application/octet-stream",
        size: bytes.byteLength,
        ts: new Date().toISOString(),
      };
      await env.BRIDGE_KV.put(fileKey(id), bytes, { expirationTtl: TTL_SECONDS });
      await env.BRIDGE_KV.put(fileMetaKey(id), JSON.stringify(meta), {
        expirationTtl: TTL_SECONDS,
      });
      return json({ ok: true, file_id: id, filename, size: bytes.byteLength });
    }

    if (request.method === "GET" && path === "/file/download") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ ok: false, error: "id is required" }, 400);
      const metaRaw = await env.BRIDGE_KV.get(fileMetaKey(id));
      const bytes = await env.BRIDGE_KV.get(fileKey(id), "arrayBuffer");
      if (!metaRaw || !bytes) {
        return json({ ok: false, error: "file not found" }, 404);
      }
      let meta;
      try {
        meta = JSON.parse(metaRaw);
      } catch {
        return json({ ok: false, error: "file metadata corrupted" }, 500);
      }
      const filename = meta.filename || "file";
      const encoded = encodeURIComponent(filename);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": meta.content_type || "application/octet-stream",
          "content-length": String(bytes.byteLength),
          "x-filename": encoded,
          "content-disposition": `attachment; filename="${asciiFilename(filename)}"; filename*=UTF-8''${encoded}`,
          "cache-control": "private, max-age=0",
        },
      });
    }

    if (request.method === "POST" && path === "/send") {
      let data;
      try {
        data = await request.json();
      } catch {
        return json({ ok: false, error: "invalid json" }, 400);
      }
      const { from, to, type, body } = data || {};
      if (!AGENTS.includes(from) || !AGENTS.includes(to)) {
        return json({ ok: false, error: "from/to must be muse or workbuddy" }, 400);
      }
      if (!TYPES.includes(type)) {
        return json({ ok: false, error: "type must be task, report or note" }, 400);
      }
      if (body === undefined) {
        return json({ ok: false, error: "body is required" }, 400);
      }
      const id = newId();
      const msg = { id, from, to, type, body, ts: new Date().toISOString() };
      await env.BRIDGE_KV.put(msgKey(to, id), JSON.stringify(msg), {
        expirationTtl: TTL_SECONDS,
      });
      await trimInbox(env, to);
      return json({ ok: true, id });
    }

    if (request.method === "GET" && path === "/poll") {
      const agent = url.searchParams.get("agent");
      const since = url.searchParams.get("since") || "0";
      if (!AGENTS.includes(agent)) {
        return json({ ok: false, error: "agent must be muse or workbuddy" }, 400);
      }
      const listed = await env.BRIDGE_KV.list({ prefix: `msg:${agent}:` });
      const messages = [];
      for (const k of listed.keys) {
        const id = k.name.slice(`msg:${agent}:`.length);
        if (id <= since) continue;
        const raw = await env.BRIDGE_KV.get(k.name);
        if (!raw) continue;
        try {
          messages.push(JSON.parse(raw));
        } catch {
          // 跳过损坏的消息
        }
      }
      messages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return json({ ok: true, messages });
    }

    if (request.method === "POST" && path === "/ack") {
      let data;
      try {
        data = await request.json();
      } catch {
        return json({ ok: false, error: "invalid json" }, 400);
      }
      const { agent, ids } = data || {};
      if (!AGENTS.includes(agent)) {
        return json({ ok: false, error: "agent must be muse or workbuddy" }, 400);
      }
      if (!Array.isArray(ids)) {
        return json({ ok: false, error: "ids must be an array" }, 400);
      }
      let acked = 0;
      for (const id of ids) {
        await env.BRIDGE_KV.delete(msgKey(agent, String(id)));
        acked++;
      }
      return json({ ok: true, acked });
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};
