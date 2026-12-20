import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createComponent } from "../lib/wake.js";
import { createRelay } from "../lib/relay.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quick = { pollMs: 10, freshMs: 50, retryMs: 200, startTimeoutMs: 500, hungAfter: 3 };

test("并发请求只触发一次安装/启动（单飞），并等到就绪", async () => {
  let launches = 0, ready = false;
  const c = createComponent({
    ...quick,
    launch: async () => { launches++; setTimeout(() => (ready = true), 80); },
    probe: async () => ready,
  });
  const r = await Promise.all([c.ensure(1000), c.ensure(1000), c.ensure(1000)]);
  assert.deepEqual(r, [true, true, true]);
  assert.equal(launches, 1);
  assert.equal(c.status().phase, "up");
});

test("等待超时返回 false，但唤醒继续；下一次请求直接接上", async () => {
  let ready = false;
  const c = createComponent({ ...quick, startTimeoutMs: 2000, launch: async () => { setTimeout(() => (ready = true), 150); }, probe: async () => ready });
  assert.equal(await c.ensure(30), false);
  assert.equal(await c.ensure(1000), true);
});

test("waitMs=0 只触发唤醒、不等待", async () => {
  let ready = false, launches = 0;
  const c = createComponent({ ...quick, launch: async () => { launches++; setTimeout(() => (ready = true), 60); }, probe: async () => ready });
  assert.equal(await c.ensure(0), false);
  await sleep(200);
  assert.equal(launches, 1);
  assert.equal(c.status().phase, "up"); // 后台已经完成唤醒，没有任何请求在等
});

test("安装失败进入冷却期：冷却内不阻塞，冷却后重试", async () => {
  let launches = 0;
  const c = createComponent({ ...quick, launch: async () => { launches++; if (launches === 1) throw new Error("boom"); }, probe: async () => true });
  assert.equal(await c.ensure(1000), false);
  const t = Date.now();
  assert.equal(await c.ensure(1000), false); // 冷却内立即返回
  assert.ok(Date.now() - t < 50);
  await sleep(250);
  assert.equal(await c.ensure(1000), true);
  assert.equal(launches, 2);
});

test("运行中进程消失：探测失败后 kick 拉起并重新就绪", async () => {
  let alive = true, kicks = 0;
  const c = createComponent({ ...quick, launch: async () => {}, probe: async () => alive, kick: () => { kicks++; alive = true; } });
  assert.equal(await c.ensure(500), true);
  alive = false;
  await sleep(80); // 超过 freshMs
  assert.equal(await c.ensure(500), true);
  assert.ok(kicks >= 1);
});

test("曾经正常、现在连续探测失败：判定卡死并强制重启", async () => {
  let healthy = true, restarts = 0;
  const c = createComponent({ ...quick, launch: async () => {}, probe: async () => healthy, restartHung: () => { restarts++; healthy = true; } });
  assert.equal(await c.ensure(500), true);
  healthy = false;
  await sleep(80);
  assert.equal(await c.ensure(1000), true);
  assert.equal(restarts, 1);
});

test("还没正常过的启动阶段不会被当成卡死而强杀", async () => {
  let ready = false, restarts = 0;
  const c = createComponent({ ...quick, startTimeoutMs: 2000, launch: async () => { setTimeout(() => (ready = true), 100); }, probe: async () => ready, restartHung: () => restarts++ });
  assert.equal(await c.ensure(1500), true);
  assert.equal(restarts, 0);
});

test("launch 返回 false 表示组件被配置为跳过，永远视为可用", async () => {
  const c = createComponent({ ...quick, launch: async () => false, probe: async () => false });
  assert.equal(await c.ensure(500), true);
  assert.equal(c.status().phase, "skipped");
  assert.equal(await c.ensure(500), true);
});

// ---------- 中转层：先唤醒再路由 ----------
function listen(server) {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
}

test("中转：请求会等唤醒完成后才路由；/__health 不被拖住；/__wake 返回状态", async () => {
  const upstream = http.createServer((req, res) => res.end("hello"));
  const upPort = await listen(upstream);
  const routes = [];
  let woken = false;
  const relay = createRelay({
    getRoutes: () => routes,
    beforeRequest: async () => {
      if (woken) return;
      await sleep(150);
      woken = true;
      // 唤醒完成后入站路由才被发现：没等就会 404
      routes.push({ prefix: "/in", target: new URL(`http://127.0.0.1:${upPort}`), keepHost: true });
    },
    status: () => ({ demo: "up" }),
  });
  const port = await listen(relay);
  try {
    const t0 = Date.now();
    const h = await fetch(`http://127.0.0.1:${port}/__health`);
    assert.equal(h.status, 200);
    assert.ok(Date.now() - t0 < 100, "health 不应等待唤醒");

    const r = await fetch(`http://127.0.0.1:${port}/in/x`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "hello");
    assert.ok(woken);

    const w = await (await fetch(`http://127.0.0.1:${port}/__wake`)).json();
    assert.deepEqual(w, { ok: true, demo: "up" });
  } finally {
    relay.close(); upstream.close(); relay.closeAllConnections?.();
  }
});

test("中转：不传 beforeRequest 时行为不变（找不到路由即 404）", async () => {
  const relay = createRelay({ getRoutes: () => [] });
  const port = await listen(relay);
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/anything`)).status, 404);
  } finally { relay.close(); relay.closeAllConnections?.(); }
});
