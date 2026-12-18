// Vercel Node.js Function：纯中转（Vercel 无法常驻进程，所以不含 3x-ui / EasyTier 安装功能）
// 上游由 TARGET / WS_TARGET 控制；可选 ROUTES(JSON) 按路径前缀分流到多个上游。
import { createRelay, defaultsFromEnv, parseRoutesEnv } from "../lib/relay.js";

const routes = parseRoutesEnv(process.env.ROUTES);
const { http, ws } = defaultsFromEnv();

export default createRelay({ getRoutes: () => routes, http, ws });
