import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const publicDir = new URL("../public/", import.meta.url);
const source = (name) => readFileSync(new URL(name, publicDir), "utf8");
const apiSource = source("api.js");
const connectionError = { message: "连不上发布机，可能正在重启" };

function loadApi(fetch) {
  const window = {};
  const context = vm.createContext({ window, fetch });
  vm.runInContext(apiSource, context);
  return { api: window.VK, context };
}

test("ACC-done-02 作品操作用同一个 POST，并读取收起和未收起的回执", async () => {
  const requests = [];
  const result = { canceled: ["p1"], editsCleared: ["p2"], running: [{ publishId: "p3", platform: "douyin", message: "抖音正在发，没收" }] };
  const { api } = loadApi(async (path, options) => {
    requests.push([path, options.method]);
    return Response.json(result);
  });
  assert.deepEqual(await api.settleWork("作品/a"), result);
  assert.deepEqual(requests, [["/api/works/%E4%BD%9C%E5%93%81%2Fa/settle", "POST"]]);
});

test("ACC-words-04 断网和网关报错统一文案，写操作只发送一次", async () => {
  const failures = [
    () => { throw new TypeError("Failed to fetch"); },
    () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("connection closed")); },
    })),
    () => new Response("<h1>Bad Gateway</h1>", { status: 502 }),
    () => Response.json({ error: { message: "Service Unavailable" } }, { status: 503 }),
    () => new Response(null, { status: 504 }),
  ];
  for (const fail of failures) {
    let requests = 0;
    const { api } = loadApi(async () => { requests++; return fail(); });
    await assert.rejects(api.request("/api/accounts/a1/logout", { method: "POST", body: { accountId: "a1" } }), connectionError);
    assert.equal(requests, 1);
  }
});

test("ACC-words-04 其他请求错误用人话，保留页面需要的结构化细节", async () => {
  const error = { message: "排期撞车", code: "E_SCHEDULE_CONFLICT", suggestedAt: 123, publishId: "p1", problems: [] };
  const { api } = loadApi(async () => Response.json({ ok: false, error }, { status: 409 }));
  await assert.rejects(api.request("/api/schedule"), error);

  const responses = [
    new Response("Not Found", { status: 404 }),
    Response.json({ ok: false, error: { message: "上次请求返回 HTTP 500" } }),
    Response.json({ ok: false, error: { message: "TypeError: Failed to fetch" } }),
  ];
  for (const response of responses) {
    const { api } = loadApi(async () => response);
    await assert.rejects(api.request("/api/today"), { message: "请求没成功，请再试一次" });
  }
});

test("ACC-words-04 请求恢复后，ACC-live-03 继续读取数据", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let reads = 0;
  const { api, context } = loadApi(async () => {
    reads++;
    if (reads === 1) throw new TypeError("Failed to fetch");
    if (reads === 2) return new Response(null, { status: 503 });
    return Response.json({ awaiting: [] });
  });
  Object.assign(context, { document: { readyState: "loading", addEventListener() {} }, Date, setTimeout });
  vm.runInContext(source("shell.js"), context);

  const retries = [];
  const loaded = context.window.VKShell.retryRead(api.today, (waitingLong) => retries.push(waitingLong));
  const settle = () => new Promise(setImmediate);
  await settle();
  assert.deepEqual(retries, [false]);
  t.mock.timers.tick(4999);
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(reads, 2);
  assert.deepEqual(retries, [false, false]);
  t.mock.timers.tick(5000);
  assert.deepEqual(await loaded, { awaiting: [] });
  assert.equal(reads, 3);
});

test("ACC-words-04 页面源码没有原始请求错误提示", () => {
  for (const name of readdirSync(publicDir).filter((entry) => /\.(html|js)$/.test(entry))) {
    assert.doesNotMatch(source(name), /\bHTTP\s+(?:\d+|\$\{)|\bFailed to fetch\b/i, name);
  }
});

test("ACC-reschedule-05 网页改发布时间总是带浏览器时区，冲突明细和建议时间留在错误上", async () => {
  const requests = [];
  const error = { message: "B站：隔得太近", code: "plan_min_gap", suggestedAt: 5, conflicts: [{ publishId: "p1" }], suggestion: [{ publishId: "p1", to: 5 }] };
  const { api } = loadApi(async (path, options) => {
    requests.push([path, options.method, JSON.parse(options.body)]);
    return Response.json({ ok: false, error }, { status: 400 });
  });
  const items = [{ publishId: "p1", at: 1, state: "queued", rev: 0, to: 2 }];
  await assert.rejects(api.reschedulePublishes({ requestId: "r1", items }), (err) => {
    for (const key of ["message", "code", "suggestedAt", "conflicts", "suggestion"]) assert.equal(JSON.stringify(err[key]), JSON.stringify(error[key]), key);
    return true;
  });
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(requests, [["/api/publishes/reschedule", "POST", { requestId: "r1", timeZone, items }]]);
});

test("ACC-cal-edit-07 只有命令明确拒绝才算没有存上；断网、回执丢失都算不确定，重试原样带时区", async () => {
  const bodies = [];
  let reply;
  const { api } = loadApi(async (path, options) => {
    bodies.push(options.body);
    return reply();
  });
  const request = { requestId: "r2", timeZone: "Asia/Shanghai", items: [{ publishId: "p1", at: 1, state: "queued", rev: 0, to: 2 }] };
  const uncertain = async () => api.reschedulePublishes(request).then(() => assert.fail("应当失败"), (err) => err.uncertain);
  reply = () => { throw new TypeError("Failed to fetch"); };
  assert.equal(await uncertain(), true);
  reply = () => new Response("", { status: 502 });
  assert.equal(await uncertain(), true);
  reply = () => new Response("", { status: 200 });
  assert.equal(await uncertain(), true);
  reply = () => Response.json({ ok: false, error: { code: "command_failed", message: "出错了" } }, { status: 400 });
  assert.equal(await uncertain(), true);
  reply = () => Response.json({ ok: false, error: { code: "E_STALE", message: "变了" } }, { status: 400 });
  assert.equal(await uncertain(), false);
  assert.equal(new Set(bodies).size, 1);
});
