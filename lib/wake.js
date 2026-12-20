// 组件唤醒控制器：检测某个后台组件（3x-ui / EasyTier）是否在运行，没运行就把它拉起来。
//
// 为什么需要它：
//   Cloud Run 等平台在「没有请求在处理」时会冻结/降频容器 CPU，甚至缩容到 0。
//   冷启动那次请求返回后，后台的「下载 → 安装 → 启动 3x-ui」就被饿死，
//   之后再来的请求只会得到 502 Bad Gateway，组件永远起不来。
//   这里的做法是：请求进来时先检查，没起来就唤醒，并让这条请求等到它就绪（等待期间平台会分配 CPU）。
//
// 设计要点：
//   - ensure() 单飞：并发请求共用同一次「检测 + 唤醒」，不会重复安装/重复拉起
//   - 健康时走快速路径（freshMs 内不重复探测），不给正常的 xhttp 流量增加开销
//   - 等待超时后不会取消唤醒，它继续在后台跑，下一个请求接着等
//   - 安装失败（比如连不上 GitHub）进入冷却期，期间不阻塞请求，避免整个中转被拖死
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createComponent({
  name,
  log = () => {},
  launch, // async () => void | false：安装并拉起子进程；返回 false 表示本组件被配置为跳过
  probe, // async () => boolean：组件是否健康
  onUp, // async () => void：每次从「未就绪」变为「就绪」时调用（如 3x-ui 的入站路由发现）
  kick, // () => void：子进程已退出、正在退避等待重启时，立刻拉起
  restartHung, // () => void：子进程还活着但探测连续失败，强制重启
  freshMs = 8000,
  retryMs = 60000,
  startTimeoutMs = 90000,
  hungAfter = 3,
  pollMs = 1000,
} = {}) {
  let phase = "idle"; // idle | starting | up | failed
  let launched = false;
  let disabled = false;
  let wasUp = false;
  let lastOk = 0;
  let lastFail = 0;
  let lastError = null;
  let converging = null;

  const fail = (msg) => {
    phase = "failed";
    lastFail = Date.now();
    lastError = msg;
    log(`[${name}] ${msg}`);
  };

  async function converge() {
    try {
      if (!launched) {
        phase = "starting";
        try {
          const r = await launch();
          launched = true;
          if (r === false) { disabled = true; phase = "up"; return true; }
        } catch (e) {
          fail(`安装/启动失败: ${e.message}`);
          return false;
        }
      }

      const deadline = Date.now() + startTimeoutMs;
      let fails = 0;
      for (;;) {
        let ok = false;
        try { ok = await probe(); } catch {}
        if (ok) {
          const transition = phase !== "up";
          phase = "up";
          lastOk = Date.now();
          lastError = null;
          wasUp = true;
          if (transition) {
            try { await onUp?.(); } catch (e) { log(`[${name}] 就绪后的初始化出错: ${e.message}`); }
          }
          return true;
        }

        phase = "starting";
        fails++;
        if (wasUp && fails >= hungAfter) {
          // 曾经正常运行过，现在进程还在却连续探测失败：判定为卡死，强制重启
          log(`[${name}] 连续 ${fails} 次探测失败，判定无响应，强制重启`);
          wasUp = false;
          fails = 0;
          try { restartHung?.(); } catch {}
        } else {
          try { kick?.(); } catch {}
        }
        if (Date.now() >= deadline) {
          fail(`${Math.round(startTimeoutMs / 1000)} 秒内未就绪，请检查上面的日志（${Math.round(retryMs / 1000)} 秒后下一个请求会再次尝试唤醒）`);
          return false;
        }
        await sleep(pollMs);
      }
    } catch (e) {
      fail(`唤醒出错: ${e.message}`);
      return false;
    }
  }

  // 返回组件当前是否可用。waitMs>0 时，未就绪会等待最多 waitMs 毫秒；waitMs=0 只触发唤醒、不等待。
  async function ensure(waitMs = 0) {
    if (disabled) return true;
    const now = Date.now();
    if (phase === "up" && now - lastOk < freshMs) return true;
    if (phase === "failed" && now - lastFail < retryMs) return false;

    if (!converging) {
      if (launched && phase !== "starting") log(`[${name}] 检测到未运行或无响应，正在唤醒`);
      // await null：让下面的赋值先完成，避免 launch 里同步触发的 ensure() 再开一轮
      converging = (async () => { await null; return converge(); })().finally(() => { converging = null; });
    }
    const current = converging;
    if (waitMs <= 0) { current.catch(() => {}); return false; }

    let timer;
    const timeout = new Promise((r) => { timer = setTimeout(() => r(false), waitMs); });
    try { return await Promise.race([current, timeout]); } finally { clearTimeout(timer); }
  }

  return {
    ensure,
    // 子进程退出时调用：让下一次 ensure() 重新检测，而不是信任之前的「就绪」
    markDown() { if (phase === "up") phase = "starting"; },
    status() {
      return { phase: disabled ? "skipped" : phase, error: lastError, lastOkAgoMs: lastOk ? Date.now() - lastOk : null };
    },
  };
}
