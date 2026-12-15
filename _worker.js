import { connect } from "cloudflare:sockets";

const DEFAULT_TARGET = "http://122.143.212.35.bc.googleusercontent.com:33728";
const DROP = ["keep-alive", "proxy-authenticate", "proxy-authorization",
              "te", "trailer", "transfer-encoding", "host"];

const enc = new TextEncoder();
const dec = new TextDecoder();

// 主机名是裸 IP（IPv4 或 [IPv6]）时，fetch 会被 Cloudflare 拒绝（error 1003），改走 TCP 直连
const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^\[.*\]$/.test(h);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 测试全双工流式：curl 一个 POST 看是否边发边回
    if (url.pathname.startsWith("/__echo")) {
      const { readable, writable } = new TransformStream({
        transform(chunk, ctrl) {
          ctrl.enqueue(new TextEncoder().encode("echo:" + new TextDecoder().decode(chunk)));
        },
      });
      if (request.body) request.body.pipeTo(writable); else writable.close();
      return new Response(readable, {
        headers: { "content-type": "text/plain", "cache-control": "no-store" },
      });
    }

    const isWs = (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
    const TARGET = env.TARGET || DEFAULT_TARGET;
    const raw = isWs ? (env.WS_TARGET || TARGET) : TARGET;
    // fetch 只认 http(s)，所以 ws:// / wss:// 先换成 http:// / https://
    const base = new URL(raw.replace(/^ws/, "http"));

    // XHTTP stream-one 是一个请求体尚未结束、响应就必须同时流回的全双工 POST。
    // Cloudflare 线上的 fetch 代理层会丢掉全双工能力，所以流式 POST 默认走 TCP 直连。
    // WebSocket 不受这个限制；而且如果 WS 源站在 Cloudflare 上（例如 *.pages.dev），
    // 运行时禁止 connect() 连接 Cloudflare 自己的 IP，必须继续用 fetch。
    //
    // 例外：目标（包括 WS_TARGET）是裸 IPv4/IPv6 时，fetch 会报 1003，
    // 因此裸 IP 一律优先走 rawProxy，即使请求是 WebSocket 也保留这条规则。
    const isIpTarget = isIp(base.hostname);
    const isStreamingPost = !isWs && request.method === "POST" && request.body !== null;
    const forceFetch = env.USE_FETCH === "1";
    const forceRaw = env.FORCE_RAW === "1";
    const useRaw = isIpTarget || forceRaw || (!forceFetch && isStreamingPost);
    if (useRaw) return rawProxy(request, base, isWs, ctx);

    // 普通 HTTP/WebSocket 反代
    const upstream = new URL(url.pathname + url.search, base);

    const headers = new Headers(request.headers);
    DROP.forEach((h) => headers.delete(h));
    if (!isWs) { headers.delete("connection"); headers.delete("upgrade"); }

    const resp = await fetch(new Request(upstream, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    }));

    // WebSocket 的 101 响应必须原样返回，重新包装会丢掉 webSocket
    if (resp.status === 101) return resp;

    const out = new Response(resp.body, resp);
    out.headers.set("cache-control", "no-store");
    out.headers.set("x-accel-buffering", "no");
    return out;
  },
};

/* ------------------------------------------------------------------ */
/* 以下是裸 IP 直连的实现：手写 HTTP/1.1 + WebSocket 帧                  */
/* ------------------------------------------------------------------ */

function concat(a, b) {
  if (!a.length) return b;
  const o = new Uint8Array(a.length + b.length);
  o.set(a); o.set(b, a.length);
  return o;
}
function concatAll(list) {
  let n = 0; for (const x of list) n += x.length;
  const o = new Uint8Array(n); let p = 0;
  for (const x of list) { o.set(x, p); p += x.length; }
  return o;
}
function indexOfCRLF(buf) {
  for (let i = 0; i < buf.length - 1; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
  return -1;
}
function indexOfHeaderEnd(buf) {
  for (let i = 0; i < buf.length - 3; i++)
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  return -1;
}
// 请求体用 chunked 编码时，给每个数据块加上 "长度\r\n...\r\n"
function frameChunk(v) {
  const h = enc.encode(v.length.toString(16) + "\r\n");
  const o = new Uint8Array(h.length + v.length + 2);
  o.set(h); o.set(v, h.length);
  o[o.length - 2] = 13; o[o.length - 1] = 10;
  return o;
}

async function rawProxy(request, base, isWs, ctx) {
  const url = new URL(request.url);
  const tls = base.protocol === "https:";
  const socket = connect(
    { hostname: base.hostname.replace(/^\[|\]$/g, ""), port: Number(base.port) || (tls ? 443 : 80) },
    { secureTransport: tls ? "on" : "off" },
  );
  try {
    await socket.opened;
  } catch (e) {
    return new Response("upstream connect failed: " + (e && e.message), { status: 502 });
  }

  // ---- 组装请求头 ----
  const headers = new Headers(request.headers);
  DROP.forEach((h) => headers.delete(h));
  headers.set("host", base.host);
  if (isWs) {
    headers.delete("sec-websocket-extensions"); // 不协商压缩，否则帧内容无法原样转发
    headers.set("connection", "Upgrade");
    headers.set("upgrade", "websocket");
  } else {
    headers.delete("upgrade");
    headers.set("connection", "close"); // 一个请求一条连接，源站响应完就关
  }

  const hasBody = !!request.body && request.method !== "GET" && request.method !== "HEAD";
  let chunked = false;
  if (hasBody) {
    if (!headers.has("content-length")) { headers.set("transfer-encoding", "chunked"); chunked = true; }
  } else if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("content-length", "0");
  }

  let head = `${request.method} ${url.pathname}${url.search} HTTP/1.1\r\n`;
  for (const [k, v] of headers) head += `${k}: ${v}\r\n`;
  head += "\r\n";

  // ---- 上行：边读请求体边写 socket（不 await，保证全双工）----
  const writer = socket.writable.getWriter();
  const upload = (async () => {
    try {
      await writer.write(enc.encode(head));
      if (hasBody) {
        const r = request.body.getReader();
        for (;;) {
          const { value, done } = await r.read();
          if (done) break;
          if (!value.length) continue; // 空块在 chunked 里代表结束，必须跳过
          await writer.write(chunked ? frameChunk(value) : value);
        }
        if (chunked) await writer.write(enc.encode("0\r\n\r\n"));
      }
    } catch {
      try { socket.close(); } catch {}
    }
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(upload);

  // ---- 下行：解析响应头 ----
  const reader = socket.readable.getReader();
  let buf = new Uint8Array(0);
  const fill = async () => {
    const { value, done } = await reader.read();
    if (done) return false;
    buf = concat(buf, value);
    return true;
  };
  const bad = (msg) => { try { socket.close(); } catch {} return new Response(msg, { status: 502 }); };

  let status, statusText, rh;
  try {
    for (;;) {
      let end;
      while ((end = indexOfHeaderEnd(buf)) < 0) {
        if (!(await fill())) return bad("upstream closed before response");
      }
      const lines = dec.decode(buf.subarray(0, end)).split("\r\n");
      buf = buf.subarray(end + 4);
      const m = /^HTTP\/\d(?:\.\d)? (\d{3}) ?(.*)$/.exec(lines[0]);
      if (!m) return bad("bad upstream status line");
      status = +m[1]; statusText = m[2];
      rh = new Headers();
      for (const l of lines.slice(1)) {
        const i = l.indexOf(":");
        if (i > 0) { try { rh.append(l.slice(0, i).trim(), l.slice(i + 1).trim()); } catch {} }
      }
      if (status >= 100 && status < 200 && status !== 101) continue; // 跳过 100 Continue 等
      break;
    }
  } catch (e) {
    return bad("upstream error: " + (e && e.message));
  }

  // ---- WebSocket ----
  if (status === 101 && isWs) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    bridgeWs(server, writer, reader, buf, socket);
    const h = new Headers();
    const p = rh.get("sec-websocket-protocol");
    if (p) h.set("sec-websocket-protocol", p);
    return new Response(null, { status: 101, webSocket: client, headers: h });
  }

  // ---- 普通响应体 ----
  const te = (rh.get("transfer-encoding") || "").toLowerCase();
  const cl = rh.get("content-length");
  rh.delete("transfer-encoding"); rh.delete("connection"); rh.delete("keep-alive");

  let body = null;
  if (request.method === "HEAD" || status === 204 || status === 304) {
    try { socket.close(); } catch {}
  } else {
    const mode = te.includes("chunked") ? "chunked"
      : (cl !== null && /^\d+$/.test(cl)) ? "length" : "close";
    let remain = mode === "length" ? +cl : 0;
    let state = 0; // chunked: 0=读块大小 1=读数据 2=块尾CRLF 3=trailer
    const finish = (ctrl) => {
      try { ctrl.close(); } catch {}
      try { socket.close(); } catch {}
    };
    body = new ReadableStream({
      async pull(ctrl) {
        try {
          if (mode === "close") {
            if (!buf.length && !(await fill())) return finish(ctrl);
            const b = buf; buf = new Uint8Array(0);
            ctrl.enqueue(b);
            return;
          }
          if (mode === "length") {
            if (remain === 0) return finish(ctrl);
            if (!buf.length && !(await fill())) throw new Error("upstream closed early");
            const n = Math.min(remain, buf.length);
            ctrl.enqueue(buf.subarray(0, n)); buf = buf.subarray(n); remain -= n;
            if (remain === 0) finish(ctrl);
            return;
          }
          for (;;) {
            if (state === 0) {
              const i = indexOfCRLF(buf);
              if (i < 0) { if (!(await fill())) throw new Error("eof in chunk header"); continue; }
              remain = parseInt(dec.decode(buf.subarray(0, i)).split(";")[0].trim(), 16);
              buf = buf.subarray(i + 2);
              if (Number.isNaN(remain)) throw new Error("bad chunk size");
              state = remain === 0 ? 3 : 1;
            } else if (state === 1) {
              if (!buf.length && !(await fill())) throw new Error("eof in chunk data");
              const n = Math.min(remain, buf.length);
              ctrl.enqueue(buf.subarray(0, n)); buf = buf.subarray(n); remain -= n;
              if (remain === 0) state = 2;
              return;
            } else if (state === 2) {
              while (buf.length < 2) if (!(await fill())) throw new Error("eof after chunk");
              buf = buf.subarray(2); state = 0;
            } else {
              const i = indexOfCRLF(buf);
              if (i < 0) { if (!(await fill())) return finish(ctrl); continue; }
              buf = buf.subarray(i + 2);
              if (i === 0) return finish(ctrl);
            }
          }
        } catch (e) {
          try { ctrl.error(e); } catch {}
          try { socket.close(); } catch {}
        }
      },
      cancel() { try { socket.close(); } catch {} },
    });
  }

  const out = new Response(body, { status, statusText, headers: rh });
  out.headers.set("cache-control", "no-store");
  out.headers.set("x-accel-buffering", "no");
  return out;
}

/* ---------------- WebSocket 桥接：Worker 侧 WS <-> 源站 TCP 上的 WS 帧 ---------------- */

// 客户端 -> 服务端的帧必须带掩码
function wsFrame(opcode, payload) {
  const len = payload.length;
  const hl = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const o = new Uint8Array(hl + 4 + len);
  o[0] = 0x80 | opcode;
  if (len < 126) o[1] = 0x80 | len;
  else if (len < 65536) { o[1] = 0x80 | 126; o[2] = len >> 8; o[3] = len & 255; }
  else { o[1] = 0x80 | 127; new DataView(o.buffer).setUint32(6, len); }
  const mask = crypto.getRandomValues(new Uint8Array(4));
  o.set(mask, hl);
  for (let i = 0; i < len; i++) o[hl + 4 + i] = payload[i] ^ mask[i & 3];
  return o;
}

function bridgeWs(ws, writer, reader, buf, socket) {
  let closed = false;
  const send = (op, payload) => writer.write(wsFrame(op, payload)).catch(() => {});
  const shutdown = (code) => {
    if (closed) return;
    closed = true;
    try { ws.close(code); } catch {}
    try { socket.close(); } catch {}
  };

  // 客户端 -> 源站
  ws.addEventListener("message", (e) => {
    const d = e.data;
    if (typeof d === "string") send(1, enc.encode(d));
    else send(2, new Uint8Array(d));
  });
  ws.addEventListener("close", async () => {
    if (closed) return;
    closed = true;
    await send(8, new Uint8Array([3, 232])); // 1000
    try { socket.close(); } catch {}
  });
  ws.addEventListener("error", () => { closed = true; try { socket.close(); } catch {} });

  // 源站 -> 客户端
  (async () => {
    let frags = [], fragOp = 1;
    try {
      for (;;) {
        for (;;) {
          if (buf.length < 2) break;
          const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) {
            if (buf.length < 4) break;
            len = (buf[2] << 8) | buf[3]; off = 4;
          } else if (len === 127) {
            if (buf.length < 10) break;
            len = Number(new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getBigUint64(2)); off = 10;
          }
          const mk = masked ? 4 : 0;
          if (buf.length < off + mk + len) break;
          const payload = buf.slice(off + mk, off + mk + len);
          if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[off + (i & 3)];
          buf = buf.subarray(off + mk + len);

          if (op === 8) {
            const code = len >= 2 ? (payload[0] << 8) | payload[1] : 1000;
            await send(8, payload.subarray(0, 2));
            shutdown(code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000);
            return;
          }
          if (op === 9) { send(10, payload); continue; } // ping -> pong
          if (op === 10) continue;
          if (op === 1 || op === 2) { fragOp = op; frags = []; }
          frags.push(payload);
          if (fin) {
            const all = frags.length === 1 ? frags[0] : concatAll(frags);
            frags = [];
            ws.send(fragOp === 1 ? dec.decode(all) : all);
          }
        }
        const { value, done } = await reader.read();
        if (done) break;
        buf = concat(buf, value);
      }
    } catch {}
    shutdown(1000);
  })();
}
