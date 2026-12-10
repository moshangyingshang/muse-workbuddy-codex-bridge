// 本地自测：用内存 KV 模拟，跑通 muse 发 task -> workbuddy 收到 -> 回 report -> muse 收到
// 的完整闭环，直接调用 Worker 真实 handler，不联网、不部署。
// 用法：node scripts/selftest.mjs
import worker from "../src/index.js";

const TOKEN = "test-token-please-change";

class MockKV {
  constructor() {
    this.store = new Map();
  }
  async get(k) {
    const v = this.store.get(k);
    return v === undefined ? null : v;
  }
  async put(k, v, _opts) {
    this.store.set(k, String(v));
  }
  async delete(k) {
    this.store.delete(k);
  }
  async list({ prefix }) {
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

const env = { BRIDGE_TOKEN: TOKEN, BRIDGE_KV: new MockKV() };

function req(method, path, body, token = TOKEN) {
  const headers = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  return new Request(`https://bridge.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

async function call(r) {
  const res = await worker.fetch(r, env);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }
  return { status: res.status, data };
}

async function main() {
  // 1. 健康检查不需要鉴权
  let r = await call(new Request("https://bridge.test/health"));
  check("health ok without auth", r.status === 200 && r.data?.ok === true);

  // 2. 错误 token -> 401
  r = await call(
    req("POST", "/send", { from: "muse", to: "workbuddy", type: "task", body: {} }, "wrong-token")
  );
  check("wrong token -> 401", r.status === 401);

  // 3. muse 给 workbuddy 派一个 task
  const task = {
    title: "部署连接器",
    steps: ["拉取仓库", "安装依赖", "wrangler deploy"],
    cwd: "C:\\projects\\gmail-outlook-to-qq-connector",
    acceptance: "/health 返回 ok，/push 返回 ok 且 QQ 收到直推",
  };
  r = await call(req("POST", "/send", { from: "muse", to: "workbuddy", type: "task", body: task }));
  check("muse sends task", r.status === 200 && r.data?.ok === true && typeof r.data?.id === "string");
  const taskId = r.data?.id;

  // 4. workbuddy 轮询，拿到这个 task
  r = await call(req("GET", "/poll?agent=workbuddy"));
  check(
    "workbuddy polls task",
    r.status === 200 &&
      r.data?.messages?.length === 1 &&
      r.data.messages[0].id === taskId &&
      r.data.messages[0].body.title === "部署连接器"
  );

  // 5. 带 since 再轮询，已看过的不会重复出现
  r = await call(req("GET", `/poll?agent=workbuddy&since=${taskId}`));
  check("poll since filters seen", r.status === 200 && r.data?.messages?.length === 0);

  // 6. workbuddy 确认已读，收件箱清空
  r = await call(req("POST", "/ack", { agent: "workbuddy", ids: [taskId] }));
  check("workbuddy ack", r.status === 200 && r.data?.acked === 1);
  r = await call(req("GET", "/poll?agent=workbuddy"));
  check("inbox empty after ack", r.status === 200 && r.data?.messages?.length === 0);

  // 7. workbuddy 发 report 回来
  const report = {
    status: "done",
    summary: "部署完成，/health 返回 ok",
    files_changed: ["wrangler.toml"],
    errors: [],
    task_id: taskId,
  };
  r = await call(
    req("POST", "/send", { from: "workbuddy", to: "muse", type: "report", body: report })
  );
  check("workbuddy sends report", r.status === 200 && r.data?.ok === true);

  // 8. muse 轮询，拿到 report
  r = await call(req("GET", "/poll?agent=muse"));
  check(
    "muse polls report",
    r.status === 200 &&
      r.data?.messages?.length === 1 &&
      r.data.messages[0].body.status === "done"
  );
  const reportId = r.data.messages[0].id;

  // 9. muse 确认已读
  r = await call(req("POST", "/ack", { agent: "muse", ids: [reportId] }));
  check("muse ack", r.status === 200 && r.data?.acked === 1);

  // 10. 非法收件人被拒绝
  r = await call(req("POST", "/send", { from: "muse", to: "someone", type: "task", body: {} }));
  check("invalid agent -> 400", r.status === 400);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
