// EasyTier 环境变量兼容与日志脱敏。
// v2.6.x 的 -w 只接受完整 config-server URL；旧版可以只填官方 Web 的用户名/token。
export const DEFAULT_EASYTIER_WEB_CONFIG_SERVER = "udp://config-server.easytier.cn:22020";

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SECRET_FLAGS = new Set(["-w", "--config-server", "--network-secret"]);

export function resolveEasyTierWebConfig(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (URL_SCHEME.test(raw)) return raw;
  return `${DEFAULT_EASYTIER_WEB_CONFIG_SERVER}/${encodeURIComponent(raw)}`;
}

// 优先使用新变量 EASYTIER_CONFIG_SERVER；EASYTIERWEB_USERNAME 为旧项目兼容名。
export function easyTierWebConfigValue(env = process.env) {
  return [env.EASYTIER_CONFIG_SERVER, env.EASYTIERWEB_USERNAME]
    .map((value) => String(value ?? "").trim())
    .find(Boolean) || "";
}

export function resolveEasyTierWebConfigFromEnv(env = process.env) {
  return resolveEasyTierWebConfig(easyTierWebConfigValue(env));
}

export function easyTierWebConfigSecrets(raw, resolved = "") {
  const values = new Set([raw, resolved]);
  for (const candidate of [raw, resolved]) {
    if (!candidate) continue;
    try {
      const url = new URL(String(candidate));
      const token = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
      if (token) {
        values.add(token);
        values.add(encodeURIComponent(token));
      }
    } catch {}
  }
  return [...values].filter((value) => typeof value === "string" && value.length >= 4);
}

export function renderEasyTierArgs(args, secrets = []) {
  const ordered = [...new Set(secrets)]
    .filter((value) => typeof value === "string" && value.length >= 4)
    .sort((a, b) => b.length - a.length);
  const out = [];

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (SECRET_FLAGS.has(arg)) {
      out.push(arg);
      if (i + 1 < args.length) {
        out.push("***");
        i++;
      }
      continue;
    }
    if (/^--(?:config-server|network-secret)=/i.test(arg)) {
      out.push(arg.replace(/=.*$/, "=***"));
      continue;
    }

    let safe = arg;
    for (const secret of ordered) safe = safe.split(secret).join("***");
    out.push(safe);
  }
  return out.join(" ");
}

export function easyTierArgSecrets(args) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (SECRET_FLAGS.has(arg) && i + 1 < args.length) {
      values.push(String(args[i + 1]));
      i++;
      continue;
    }
    const match = /^--(?:config-server|network-secret)=(.+)$/i.exec(arg);
    if (match) values.push(match[1]);
  }
  return values;
}

export function redactEasyTierLogLine(line, secrets = []) {
  let out = String(line).replace(
    /(network_secret\s*[=:]\s*)(["']?).*?\2(\s*[,}]?\s*)$/i,
    '$1"***"$3'
  );
  const ordered = [...new Set(secrets)]
    .filter((value) => typeof value === "string" && value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of ordered) out = out.split(secret).join("***");
  return out;
}
