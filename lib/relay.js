// 通用中转核心：HTTP(xhttp 全模式) + WebSocket，按「路径前缀」路由到不同上游。
// Vercel 的 api/index.js 与容器入口 container.js 共用这一份代码。
import http from "node:http";
import https from "node:https";
import { WebSocketServer, WebSocket } from "ws";

// 与旧版保持一致：不设置 TARGET 时用这个默认上游（设为 TARGET=off 可关闭默认中转）
export const DEFAULT_TARGET = "http://122.143.212.35.bc.googleusercontent.com:33728";

const HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

const agents = {
  "http:": new http.Agent({ keepAlive: true }),
  "https:": new https.Agent({ keepAlive: true }),
};

// keepHost：转发给本机服务(3x-ui / xray 入站)时保留客户端原 Host，
// 这样面板的同源校验、入站里配置的 host 都能正常工作。
function cleanHeaders(src, { keepHost = false, drop = () => false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "host" && keepHost) { out[k] = v; continue; }
    if (HOP.has(k) || drop(k)) continue;
    out[k] = v;
  }
  return out;
}

// ---------------- 路由表 ----------------
export function normalizePrefix(p) {
  let s = String(p || "/");
  if (!s.startsWith("/")) s = "/" + s;
  return s.replace(/\/+$/, ""); // "" 表示根路径 /
}

const pathOf = (url) => {
  const q = url.indexOf("?");
  return q < 0 ? url : url.slice(0, q);
};

const matches = (prefix, pathname) =>
  prefix === "" || pathname === prefix || pathname.startsWith(prefix + "/");

// 最长前缀优先；同长度先到先得（所以 ROUTES 手写项优先于自动发现项）
function pick(routes, pathname) {
  let best = null;
  for (const r of routes) {
    if (!matches(r.prefix, pathname)) continue;
    if (!best || r.prefix.length > best.prefix.length) best = r;
  }
  return best;
}

const asHttp = (u) => new URL(u.href.replace(/^ws/, "http"));
const asWs = (u) => new URL(u.href.replace(/^http/, "ws"));
const isLocalUrl = (u) => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(u).hostname);

// ROUTES 环境变量：{"/hk":"ws://127.0.0.1:34000","/panel2":"http://10.0.0.5:2053"}
export function parseRoutesEnv(raw) {
  if (!raw) return [];
  let obj;
  try { obj = JSON.parse(raw); } catch {
    console.error("[relay] ROUTES 不是合法 JSON，已忽略");
    return [];
  }
  const out = [];
  for (const [p, u] of Object.entries(obj)) {
    try {
      out.push({ prefix: normalizePrefix(p), target: new URL(u), keepHost: isLocalUrl(u), label: "env" });
    } catch { console.error(`[relay] ROUTES 中 ${p} 的目标无效：${u}`); }
  }
  return out;
}

// 默认上游：TARGET（HTTP/xhttp）与 WS_TARGET（WebSocket，后端 WS 入站端口通常不同）
export function defaultsFromEnv(env = process.env) {
  const raw = env.TARGET || DEFAULT_TARGET;
  if (/^(off|none|false|0)$/i.test(raw)) return { http: null, ws: null };
  const t = new URL(raw);
  return { http: asHttp(t), ws: asWs(new URL(env.WS_TARGET || t.href)) };
}

// ---------------- 服务器 ----------------
// beforeRequest：每个需要转发的请求/WS 升级在路由之前先 await 它（容器模式用它唤醒 3x-ui / EasyTier）；
// status：/__wake 返回的组件状态。两者都不传时行为与以前完全一致（Vercel 入口就是这样）。
export function createRelay({
  getRoutes = () => [],
  http: defHttp = null,
  ws: defWs = null,
  beforeRequest = null,
  status = null,
} = {}) {
  // 平台健康检查 / 探针、/__health 与 /__echo 不触发唤醒，更不能被唤醒拖住
  const skipWake = (req) => {
    const p = pathOf(req.url);
    if (p === "/__health" || p.startsWith("/__echo")) return true;
    return /GoogleHC|kube-probe|ELB-HealthChecker/i.test(req.headers["user-agent"] || "");
  };
  const wakeThen = (req, fn, onDead) => {
    Promise.resolve(beforeRequest()).catch((e) => console.error("[wake]", e)).then(() => {
      if (req.socket.destroyed) return onDead?.(); // 等待期间客户端已经走了
      fn();
    });
  };

  function resolve(pathname, wantWs) {
    const r = pick(getRoutes(), pathname);
    if (r) {
      if (r.ready && !r.ready()) return { status: 503 };
      return { target: wantWs ? asWs(r.target) : asHttp(r.target), keepHost: !!r.keepHost };
    }
    const d = wantWs ? defWs : defHttp;
    return d ? { target: d, keepHost: false } : { status: 404 };
  }

  // ---------- 普通 HTTP（xhttp 全模式，含 stream-one） ----------
  function proxyHttp(req, res) {
    const pathname = pathOf(req.url);
    if (beforeRequest && !skipWake(req)) {
      if (pathname === "/__wake") {
        // 手动/定时唤醒入口：唤醒并返回各组件状态（可配合 Cloud Scheduler / 监控探针保活）
        wakeThen(req, () => {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true, ...(status?.() || {}) }));
        });
        return;
      }
      // 先唤醒再路由：冷启动后入站路由要等 3x-ui 就绪才发现得到，不等就会 502 或错走默认上游
      wakeThen(req, () => forward(req, res));
      return;
    }
    forward(req, res);
  }

  function forward(req, res) {
    const pathname = pathOf(req.url);

    if (pathname.startsWith("/__echo")) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      res.flushHeaders();
      req.on("data", (d) => res.write("echo:" + d));
      req.on("end", () => res.end());
      return;
    }
    if (pathname === "/__health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end('{"ok":true}');
      return;
    }

    const hit = resolve(pathname, false);
    if (!hit.target) {
      res.writeHead(hit.status, { "content-type": "text/plain" });
      res.end(hit.status === 503 ? "Service starting, retry shortly" : "Not Found");
      return;
    }
    const { target, keepHost } = hit;
    const lib = target.protocol === "https:" ? https : http;

    const upstream = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        method: req.method,
        path: req.url,
        headers: cleanHeaders(req.headers, { keepHost }),
        agent: agents[target.protocol],
      },
      (ur) => {
        const headers = cleanHeaders(ur.headers);
        headers["cache-control"] = "no-store";
        headers["x-accel-buffering"] = "no";
        res.writeHead(ur.statusCode || 502, headers);
        res.flushHeaders(); // 立刻把响应头发给客户端，stream-one / stream-up 下载端依赖这一点
        ur.pipe(res);
        ur.on("error", () => res.destroy());
      }
    );

    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    res.on("close", () => upstream.destroy());
    req.on("aborted", () => upstream.destroy());
    req.on("error", () => upstream.destroy());

    if (req.method !== "GET" && req.method !== "HEAD") {
      upstream.flushHeaders(); // 不等第一个数据块，先把请求头发出去（stream-one 需要）
    }
    req.pipe(upstream); // 流式转发请求体（chunked），不缓冲
  }

  const server = http.createServer(proxyHttp);
  server.requestTimeout = 0; // Node 默认 5 分钟会掐断长时间的 stream-one 上传

  // ---------- WebSocket ----------
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    // 采用上游协商出的子协议（Xray 的 ?ed= 早期数据就放在 Sec-WebSocket-Protocol 里）
    handleProtocols: (_set, req) => req.__upstreamProtocol || false,
  });

  const BAD_CODES = new Set([1004, 1005, 1006, 1015]);
  const okCode = (c) => (c >= 1000 && c <= 4999 && !BAD_CODES.has(c) ? c : 1000);
  const HWM = 1 << 20;

  function pump(from, to) {
    let paused = false;
    from.on("message", (data, isBinary) => {
      if (to.readyState !== WebSocket.OPEN) return;
      to.send(data, { binary: isBinary }, () => {});
      if (!paused && to.bufferedAmount > HWM) {
        paused = true;
        from.pause();
        const t = setInterval(() => {
          if (to.readyState !== WebSocket.OPEN || to.bufferedAmount < HWM / 4) {
            clearInterval(t);
            paused = false;
            if (from.readyState === WebSocket.OPEN) from.resume();
          }
        }, 20);
      }
    });
    from.on("close", (code) => {
      if (to.readyState === WebSocket.OPEN || to.readyState === WebSocket.CONNECTING) {
        try { to.close(okCode(code)); } catch { to.terminate(); }
      }
    });
    from.on("error", () => to.terminate());
  }

  function bridge(client, upstream) {
    pump(client, upstream);
    pump(upstream, client);
    const ping = setInterval(() => {
      if (client.readyState === WebSocket.OPEN) client.ping();
    }, 25000);
    client.on("close", () => clearInterval(ping));
  }

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    if ((req.headers.upgrade || "").toLowerCase() !== "websocket") {
      socket.destroy();
      return;
    }
    if (beforeRequest && !skipWake(req)) {
      wakeThen(req, () => upgradeWs(req, socket, head));
      return;
    }
    upgradeWs(req, socket, head);
  });

  function upgradeWs(req, socket, head) {
    if (socket.destroyed) return;
    const u = new URL(req.url, "http://x");
    const hit = resolve(u.pathname, true);
    if (!hit.target) {
      socket.write(`HTTP/1.1 ${hit.status} ${hit.status === 503 ? "Service Unavailable" : "Not Found"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    const target = new URL(u.pathname + u.search, hit.target);

    const protocols = (req.headers["sec-websocket-protocol"] || "")
      .split(",").map((s) => s.trim()).filter(Boolean);

    const upstream = new WebSocket(target, protocols, {
      headers: cleanHeaders(req.headers, {
        keepHost: hit.keepHost,
        drop: (k) => k.startsWith("sec-websocket-"),
      }),
      perMessageDeflate: false,
      handshakeTimeout: 10000,
    });

    const onEarlyError = () => {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
    };
    upstream.once("error", onEarlyError);

    upstream.once("open", () => {
      upstream.off("error", onEarlyError);
      upstream.on("error", () => {});
      req.__upstreamProtocol = upstream.protocol || false;
      wss.handleUpgrade(req, socket, head, (client) => {
        client.on("error", () => {});
        bridge(client, upstream);
      });
    });

    socket.on("close", () => {
      if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    });
  }

  return server;
}
