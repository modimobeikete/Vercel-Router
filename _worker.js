const DEFAULT_TARGET = "http://122.143.212.35.bc.googleusercontent.com:33728";
const DROP = ["keep-alive", "proxy-authenticate", "proxy-authorization",
              "te", "trailer", "transfer-encoding", "host"];

export default {
  async fetch(request, env) {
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
