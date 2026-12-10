// muse-workbuddy-bridge relay
// Cloudflare Workers + KV 中继：云端 Muse 和本地 WorkBuddy 互相发消息。
// 两个收件箱：muse / workbuddy。消息体就是 JSON 文本，不搞复杂协议。
//
// 接口：
//   GET  /health                         健康检查（不需要鉴权）
//   POST /send   {from, to, type, body}  发一条消息
//   GET  /poll?agent=<name>&since=<id>   拉取发给自己的新消息
//   POST /ack    {agent, ids:[...]}      确认已读（已确认的消息会被删除）

const AGENTS = ["muse", "workbuddy"];
const TYPES = ["task", "report", "note"];
const TTL_SECONDS = 7 * 24 * 3600; // 7 天过期
const MAX_PER_INBOX = 100;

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
