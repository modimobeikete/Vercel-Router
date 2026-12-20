// 容器入口：中转(WS + HTTP/xhttp) + 可选的 3x-ui / EasyTier（由环境变量开关）
import { createRelay, defaultsFromEnv, parseRoutesEnv } from "./lib/relay.js";
import { createManager } from "./lib/manager.js";

const manager = createManager();
const staticRoutes = parseRoutesEnv(process.env.ROUTES);
const { http, ws } = defaultsFromEnv();

const server = createRelay({
  // 手写 ROUTES 优先；其后是 3x-ui 面板入口与自动发现的入站；都不匹配才走 TARGET / WS_TARGET
  getRoutes: () => [...staticRoutes, ...manager.getRoutes()],
  http,
  ws,
  // 请求进来先检测 3x-ui / EasyTier 是否在运行，没运行就唤醒（INSTALL_3XUI / INSTALL_EASYTIER 未开启时什么都不做）
  beforeRequest: manager.enabled.xui || manager.enabled.easytier ? () => manager.wake() : null,
  status: () => manager.status(),
});

const port = process.env.PORT || 8080; // Cloud Run / Container Apps 会注入 PORT
server.listen(port, "0.0.0.0", () => {
  console.log(`[init] listening on ${port}`);
  manager.start(); // 先监听端口（平台健康检查要求），再在后台安装/启动组件
});

const shutdown = () => {
  manager.stop();
  server.close();
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// 长期运行的中转：单个连接的异常不应让整个容器退出
process.on("uncaughtException", (e) => console.error("[uncaught]", e));
process.on("unhandledRejection", (e) => console.error("[unhandled]", e));
