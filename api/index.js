// Vercel Node.js Function (Fluid compute): HTTP/xhttp streaming relay + WebSocket relay
// 需要 Node 运行时（Edge 运行时无法接受 WebSocket 升级）
import http from "node:http";
import https from "node:https";
import { WebSocketServer, WebSocket } from "ws";

// xhttp（packet-up / stream-up / stream-one）上游
const TARGET = new URL(
  process.env.TARGET || "http://122.143.212.35.bc.googleusercontent.com:33728"
);
// WebSocket 上游：需要后端有单独的 WS 入站（端口不同于 xhttp）。
// 例：ws://122.143.212.35.bc.googleusercontent.com:34000
const WS_TARGET = new URL(
  process.env.WS_TARGET ||
    TARGET.href.replace(/^http/, "ws")
);

const lib = TARGET.protocol === "https:" ? https : http;
const agent = new lib.Agent({ keepAlive: true });

const HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

function cleanHeaders(src, extraDrop = () => false) {
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (HOP.has(k) || extraDrop(k)) continue;
    out[k] = v;
  }
  return out;
}

// ---------------- 普通 HTTP（xhttp 全模式，含 stream-one） ----------------
function proxyHttp(req, res) {
  if (req.url.startsWith("/__echo")) {
  res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
  res.flushHeaders();
  req.on("data", (d) => res.write("echo:" + d));
  req.on("end", () => res.end());
  return;
}
  const upstream = lib.request(
    {
      protocol: TARGET.protocol,
      hostname: TARGET.hostname,
      port: TARGET.port || (TARGET.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: req.url,
      headers: cleanHeaders(req.headers),
      agent,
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

  // 客户端断开 → 关闭上游；上游断开由上面处理
  res.on("close", () => upstream.destroy());
  req.on("aborted", () => upstream.destroy());

  if (req.method !== "GET" && req.method !== "HEAD") {
    upstream.flushHeaders(); // 不等第一个数据块，先把请求头发出去（stream-one 需要）
  }
  req.pipe(upstream); // 流式转发请求体（chunked），不缓冲
}

const server = http.createServer(proxyHttp);

// ---------------- WebSocket ----------------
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
  if ((req.headers.upgrade || "").toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }
  const u = new URL(req.url, "http://x");
  const target = new URL(u.pathname + u.search, WS_TARGET);

  const protocols = (req.headers["sec-websocket-protocol"] || "")
    .split(",").map((s) => s.trim()).filter(Boolean);

  const upstream = new WebSocket(target, protocols, {
    headers: cleanHeaders(req.headers, (k) => k.startsWith("sec-websocket-")),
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
});

export default server;
