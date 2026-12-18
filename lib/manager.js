// 容器内可选组件管理：3x-ui / EasyTier
//   INSTALL_3XUI=true      每次启动检测 GitHub 最新版，需要时下载安装，并守护运行
//   INSTALL_EASYTIER=true  同上
// 只在常驻容器里有意义（Cloud Run / Azure Container Apps / VPS），Vercel 不会加载本文件。
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { normalizePrefix } from "./relay.js";
import {
  easyTierArgSecrets,
  easyTierWebConfigSecrets,
  easyTierWebConfigValue,
  redactEasyTierLogLine,
  renderEasyTierArgs,
  resolveEasyTierWebConfig,
} from "./easytier-config.js";

const execFileP = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flag = (v, def = false) =>
  v == null || String(v).trim() === "" ? def : /^(1|true|yes|on)$/i.test(String(v).trim());

const ARCH = {
  x64: { xui: "amd64", et: "x86_64" },
  arm64: { xui: "arm64", et: "aarch64" },
}[process.arch];

// ---------------- 版本检测 / 下载 ----------------
// 用 /releases/latest 的 302 跳转取最新 tag，不走 GitHub API（共享出口 IP 下 API 很容易被限流）
async function latestTag(repo) {
  const res = await fetch(`https://github.com/${repo}/releases/latest`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  const m = /\/releases\/tag\/([^/?#]+)/.exec(res.headers.get("location") || "");
  if (!m) throw new Error(`无法解析 ${repo} 最新版本 (HTTP ${res.status})`);
  return decodeURIComponent(m[1]);
}

async function download(url, dest, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60 * 1000) });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
      return;
    } catch (e) {
      if (i >= tries) throw new Error(`下载失败 ${url}: ${e.message}`);
      await sleep(2000 * i);
    }
  }
}

// ---------------- 子进程守护 ----------------
function supervise(name, spawnFn, log, hooks = {}) {
  let stopped = false;
  let child = null;
  let delay = 1000;
  const loop = () => {
    if (stopped) return;
    const startedAt = Date.now();
    child = spawnFn();
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) readline.createInterface({ input: stream }).on("line", (l) => log(`[${name}] ${hooks.redact ? hooks.redact(l) : l}`));
    }
    child.on("error", (e) => log(`[${name}] 启动失败: ${e.message}`));
    child.on("exit", (code, sig) => {
      log(`[${name}] 退出 code=${code} signal=${sig}`);
      hooks.onExit?.();
      if (Date.now() - startedAt > 60000) delay = 1000;
      const d = delay;
      delay = Math.min(delay * 2, 30000);
      if (!stopped) setTimeout(loop, d);
    });
    hooks.onStart?.();
  };
  loop();
  return {
    stop() { stopped = true; try { child?.kill("SIGTERM"); } catch {} },
  };
}

// ---------------- 从面板 API 自动发现入站 ----------------
// 面板里新建/修改 ws 或 xhttp 入站后，自动把「入站路径 → 本机端口」加进路由表，无需改环境变量。
// 不读 xray 的 config.json：3x-ui 新增入站是通过 xray API 热加载的，磁盘上的 config.json 不会更新。
function inboundsToRoutes(list, log) {
  const routes = [];
  for (const ib of list || []) {
    if (ib.enable === false) continue;
    let ss = ib.streamSettings;
    if (typeof ss === "string") { try { ss = JSON.parse(ss); } catch { continue; } }
    if (!ss) continue;
    const net = ss.network === "splithttp" ? "xhttp" : ss.network;
    if (net !== "ws" && net !== "xhttp") continue;
    if (ss.security && ss.security !== "none") {
      log(`[routes] 跳过入站 ${ib.tag}：它自己启用了 TLS，请改为 security=none（TLS 由平台入口终结）`);
      continue;
    }
    const settings = ss[`${ss.network}Settings`] || {};
    const listen = ib.listen;
    if (typeof listen === "string" && (listen.startsWith("/") || listen.startsWith("@"))) continue; // unix socket
    const host = !listen || listen === "0.0.0.0" || listen === "::" ? "127.0.0.1" : listen;
    routes.push({
      prefix: normalizePrefix(settings.path || "/"),
      target: new URL(`http://${host}:${ib.port}`),
      keepHost: true,
      label: `${ib.tag || ib.protocol}(${net})`,
    });
  }
  return routes;
}

// ---------------- 管理器 ----------------
export function createManager({ log = (m) => console.log(m) } = {}) {
  const env = process.env;
  const wantXui = flag(env.INSTALL_3XUI);
  const wantEt = flag(env.INSTALL_EASYTIER);
  const autoUpdate = flag(env.AUTO_UPDATE, true);

  const st = { discovered: [], panel: null, panelReady: false, stops: [], timers: [] };

  // 数据目录：挂载卷到 /data 可保留 3x-ui 数据库与已下载的程序；不可写则退到临时目录
  let dataDir = env.DATA_DIR || "/data";
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch {
    dataDir = path.join(os.tmpdir(), "router-data");
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const stateFile = path.join(dataDir, "state.json");
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  const saveState = () => {
    fs.writeFileSync(stateFile + ".tmp", JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(stateFile + ".tmp", stateFile);
  };

  // ----- 下载并安装某个 release；返回安装目录 -----
  async function ensureRelease({ key, repo, pinned, asset, kind, entry }) {
    const dirFor = (tag) => path.join(dataDir, "apps", key, tag);
    const cur = state[key]?.tag;
    const curOk = cur && fs.existsSync(entry(dirFor(cur)));

    let want = pinned && pinned !== "latest" ? pinned : null;
    if (!want) {
      if (curOk && !autoUpdate) want = cur;
      else {
        try { want = await latestTag(repo); }
        catch (e) {
          if (!curOk) throw e;
          log(`[${key}] 检测最新版本失败（${e.message}），继续使用已安装的 ${cur}`);
          want = cur;
        }
      }
    }
    if (curOk && cur === want) { log(`[${key}] 已是目标版本 ${want}，跳过下载`); return dirFor(want); }

    log(`[${key}] ${curOk ? `升级 ${cur} → ${want}` : `安装 ${want}`}`);
    const tmp = path.join(dataDir, "tmp", `${key}-${Date.now()}`);
    await fsp.mkdir(tmp, { recursive: true });
    try {
      const file = path.join(tmp, asset(want));
      await download(`https://github.com/${repo}/releases/download/${want}/${asset(want)}`, file);
      const out = path.join(tmp, "x");
      await fsp.mkdir(out);
      if (kind === "tgz") await execFileP("tar", ["-xzf", file, "-C", out]);
      else await execFileP("unzip", ["-q", "-o", file, "-d", out]);
      const items = await fsp.readdir(out, { withFileTypes: true });
      const root = items.length === 1 && items[0].isDirectory() ? path.join(out, items[0].name) : out;

      await fsp.rm(dirFor(want), { recursive: true, force: true });
      await fsp.mkdir(path.dirname(dirFor(want)), { recursive: true });
      await fsp.rename(root, dirFor(want));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
    state[key] = { tag: want };
    saveState();
    if (cur && cur !== want) await fsp.rm(dirFor(cur), { recursive: true, force: true });
    log(`[${key}] 已安装 ${want}`);
    return dirFor(want);
  }

  // ----- 3x-ui -----
  async function startXui() {
    if (!ARCH) throw new Error(`不支持的 CPU 架构 ${process.arch}`);
    const root = await ensureRelease({
      key: "x-ui",
      repo: "MHSanaei/3x-ui",
      pinned: env.XUI_VERSION,
      asset: () => `x-ui-linux-${ARCH.xui}.tar.gz`,
      kind: "tgz",
      entry: (d) => path.join(d, "x-ui"),
    });
    const bin = path.join(root, "x-ui");
    await fsp.chmod(bin, 0o755);
    await fsp.chmod(path.join(root, "bin", `xray-linux-${ARCH.xui}`), 0o755).catch(() => {});

    // 面板入口：路径 / 账号 / 密码。没设置就随机生成并保存（避免公网上出现 admin/admin）
    state.panel ||= {};
    let generated = false;
    const gen = (k, fn) => { if (!state.panel[k]) { state.panel[k] = fn(); generated = true; } };
    const panelPath = env.PANEL_PATH ? normalizePrefix(env.PANEL_PATH) + "/"
      : (gen("path", () => `/p-${crypto.randomBytes(6).toString("hex")}`), state.panel.path.replace(/\/*$/, "/"));
    const user = env.PANEL_USER || (gen("user", () => `u${crypto.randomBytes(3).toString("hex")}`), state.panel.user);
    const pass = env.PANEL_PASS || (gen("pass", () => crypto.randomBytes(15).toString("base64url")), state.panel.pass);
    saveState();
    const port = Number(env.PANEL_PORT || 2053);

    const xenv = {
      ...env,
      XUI_MAIN_FOLDER: root,
      XUI_BIN_FOLDER: path.join(root, "bin"),
      XUI_DB_FOLDER: path.join(dataDir, "x-ui-data"),
      XUI_LOG_FOLDER: path.join(dataDir, "x-ui-log"),
      XUI_DB_TYPE: env.XUI_DB_TYPE || "sqlite",
    };
    await fsp.mkdir(xenv.XUI_DB_FOLDER, { recursive: true });
    await fsp.mkdir(xenv.XUI_LOG_FOLDER, { recursive: true });

    // 每次启动都用环境变量覆盖面板入口设置；面板只监听 127.0.0.1，只能经本服务的 PANEL_PATH 访问
    await execFileP(bin, [
      "setting", "-username", user, "-password", pass,
      "-port", String(port), "-webBasePath", panelPath, "-listenIP", "127.0.0.1",
    ], { env: xenv, cwd: root });

    if (generated) {
      log(`[x-ui] ★ 已自动生成面板入口（仅此一次显示，请记录；也可设置 PANEL_PATH / PANEL_USER / PANEL_PASS）`);
      log(`[x-ui]   路径: ${panelPath}   用户名: ${user}   密码: ${pass}`);
    }
    log(`[x-ui] 面板入口路径: ${panelPath}（通过本服务的 https 域名访问）`);

    st.panel = {
      prefix: normalizePrefix(panelPath),
      target: new URL(`http://127.0.0.1:${port}`),
      keepHost: true,
      label: "3x-ui panel",
      ready: () => st.panelReady,
    };

    // 用 CLI 签发一个只在进程内存里使用的 API token，轮询面板的入站列表（仅走 127.0.0.1）
    let apiToken = null;
    const mintToken = async () => {
      const { stdout } = await execFileP(bin, ["setting", "-getApiToken", "-tokenName", "router-sync", "-tokenScope", "admin"], { env: xenv, cwd: root });
      const m = /apiToken:\s*(\S+)/.exec(stdout);
      if (!m) throw new Error("无法从 x-ui setting -getApiToken 的输出中取得 token");
      apiToken = m[1];
    };
    const panelUrl = `http://127.0.0.1:${port}${panelPath}`;
    let polling = false;
    const poll = async () => {
      if (polling || !st.panelReady || !apiToken) return;
      polling = true;
      try {
        const r = await fetch(`${panelUrl}panel/api/inbounds/list`, {
          headers: { authorization: `Bearer ${apiToken}` },
          signal: AbortSignal.timeout(8000),
        });
        if (r.status === 401 || r.status === 403) { await mintToken(); return; }
        const j = await r.json();
        if (!j.success) return;
        const next = inboundsToRoutes(j.obj, log);
        const sig = (rs) => rs.map((x) => `${x.prefix}>${x.target.host}`).sort().join(",");
        if (sig(next) !== sig(st.discovered)) {
          st.discovered = next;
          log(`[routes] 入站路由已更新：${next.length ? next.map((x) => `${x.prefix || "/"} → :${x.target.port} [${x.label}]`).join("；") : "（无 ws/xhttp 入站）"}`);
        }
      } catch {} finally { polling = false; }
    };

    st.stops.push(supervise("x-ui", () => spawn(bin, ["run"], { env: xenv, cwd: root }), log, {
      onExit: () => { st.panelReady = false; },
      onStart: () => {
        (async () => {
          for (let i = 0; i < 90; i++) {
            await sleep(1000);
            try {
              const r = await fetch(panelUrl, { redirect: "manual" });
              if (r.status < 500) {
                st.panelReady = true;
                log("[x-ui] 面板已就绪");
                try { await mintToken(); await poll(); } catch (e) { log(`[routes] 无法启用入站自动发现（${e.message}），可改用 ROUTES 环境变量手写路由`); }
                return;
              }
            } catch {}
          }
          log("[x-ui] 面板 90 秒内未就绪，请检查上面的日志");
        })();
      },
    }));
    st.timers.push(setInterval(poll, 5000));
  }

  // ----- EasyTier -----
  const splitArgs = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/^(["'])(.*)\1$/, "$2"));

  async function startEasyTier() {
    if (!ARCH) throw new Error(`不支持的 CPU 架构 ${process.arch}`);
    const root = await ensureRelease({
      key: "easytier",
      repo: "EasyTier/EasyTier",
      pinned: env.EASYTIER_VERSION,
      asset: (tag) => `easytier-linux-${ARCH.et}-${tag}.zip`,
      kind: "zip",
      entry: (d) => path.join(d, "easytier-core"),
    });
    for (const f of ["easytier-core", "easytier-cli"]) await fsp.chmod(path.join(root, f), 0o755).catch(() => {});

    const explicitMachineId = String(env.EASYTIER_MACHINE_ID || env.MACHINE_ID || "").trim();
    let machineId = explicitMachineId;
    if (!machineId) {
      if (!state.machineId) {
        state.machineId = crypto.randomUUID();
        saveState();
        log("[easytier] 未设置 MACHINE_ID，已生成设备 ID 并保存到 state.json；无持久卷时每次重启都会变化，建议用 MACHINE_ID 固定");
      }
      machineId = state.machineId;
    }

    const webConfigRaw = easyTierWebConfigValue(env);
    const webConfig = resolveEasyTierWebConfig(webConfigRaw);
    const args = ["--machine-id", machineId];
    if (webConfig) {
      args.push("-w", webConfig);
      log("[easytier] 配置模式：Web 远程下发（no_tun、端口转发等实例参数以 Web 配置为准）");
      if (!fs.existsSync("/dev/net/tun")) {
        log("[easytier] 未发现 /dev/net/tun：请在 Web 配置中开启“无 TUN 模式”，否则实例无法启动");
      }
    } else {
      if (!env.EASYTIER_NETWORK_NAME) {
        log("[easytier] 未设置 EASYTIERWEB_USERNAME / EASYTIER_CONFIG_SERVER，也没有 EASYTIER_NETWORK_NAME，跳过启动");
        return;
      }
      args.push("--network-name", env.EASYTIER_NETWORK_NAME);
      if (env.EASYTIER_NETWORK_SECRET) args.push("--network-secret", env.EASYTIER_NETWORK_SECRET);
      if (env.EASYTIER_IPV4) args.push("-i", env.EASYTIER_IPV4); else args.push("-d");
      const peers = splitArgs((env.EASYTIER_PEERS || "tcp://public.easytier.top:11010").replace(/,/g, " "));
      args.push("-p", ...peers);
    }
    if (env.EASYTIER_HOSTNAME) args.push("--hostname", env.EASYTIER_HOSTNAME);
    // Web 模式下 no_tun 由下发配置决定；该参数只对直连模式有效。
    if (!webConfig) {
      const noTun = flag(env.EASYTIER_NO_TUN, !fs.existsSync("/dev/net/tun"));
      if (noTun) args.push("--no-tun");
    }
    const extraArgs = [env.EASYTIER_ARGS, env.EXTRA_ARGS]
      .filter((value) => value && String(value).trim())
      .join(" ");
    if (extraArgs) args.push(...splitArgs(extraArgs));

    const secrets = [
      env.EASYTIER_NETWORK_SECRET,
      ...easyTierWebConfigSecrets(webConfigRaw, webConfig),
      ...easyTierArgSecrets(args),
    ];
    const redact = (line) => redactEasyTierLogLine(line, secrets);
    log(`[easytier] 启动参数（已隐去密钥）: ${renderEasyTierArgs(args, secrets)}`);
    st.stops.push(supervise("easytier", () => spawn(path.join(root, "easytier-core"), args, { cwd: root }), log, { redact }));
  }

  return {
    enabled: { xui: wantXui, easytier: wantEt },
    getRoutes: () => [...(st.panel ? [st.panel] : []), ...st.discovered],
    async start() {
      log(`[init] DATA_DIR=${dataDir}（容器没有挂载卷时，重启后数据会丢失）`);
      // 各组件互不阻塞：HTTP 服务先起来，安装放后台，一个失败不影响另一个
      if (wantXui) startXui().catch((e) => log(`[x-ui] 安装/启动失败: ${e.message}`));
      if (wantEt) startEasyTier().catch((e) => log(`[easytier] 安装/启动失败: ${e.message}`));
      if (!wantXui && !wantEt) log("[init] INSTALL_3XUI / INSTALL_EASYTIER 均未开启，仅作中转");
    },
    stop() {
      st.timers.forEach(clearInterval);
      st.stops.forEach((s) => s.stop());
    },
  };
}
