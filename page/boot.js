/* Launcher for magpie's page iframe: open the local service instead of
   rendering the dashboard inside magpie's sandbox. */
(async () => {
  const status = document.getElementById("status");
  const fallback = document.getElementById("fallback");
  const link = document.getElementById("serviceLink");
  let target = "http://127.0.0.1:3418/";

  const within = (promise, ms, fallbackValue = null) => Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    new Promise((resolve) => setTimeout(() => resolve(fallbackValue), ms)),
  ]);

  try {
    if (window.magpie?.ready) await within(window.magpie.ready, 1200);
    let options = {};
    try {
      options = (await within(window.magpie?.options?.get?.(), 800, {})) || {};
    } catch {
      options = {};
    }
    const port = Number(options.servicePort);
    const local = `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 3418}/`;
    const service = window.magpie?.service;
    target = typeof service === "string" && service ? service : local;
  } catch (error) {
    status.textContent = `读取插件配置失败：${error.message}`;
  }

  link.href = target;
  fallback.hidden = false;
  status.textContent = "正在打开本地 bili 服务…";
  try {
    window.location.replace(target);
  } catch {
    status.textContent = "自动跳转被拦截，请点击下面的链接。";
  }
})();
