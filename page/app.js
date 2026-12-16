/* bili for ZCode — status and controls, served by the plugin's local service. */
"use strict";

const $ = (id) => document.getElementById(id);

function text(value) {
  return value == null || value === "" ? "—" : String(value);
}

function stateOf(store) {
  if (!store) return "尚未检查";
  if (store.error) return `错误：${store.error}`;
  if (!store.ok) return "不可读";
  return store.patched ? "刚修复为 /bili/" : "已是最新";
}

function renderProviders(zcode) {
  const byId = new Map();
  for (const store of ["legacy", "personal"]) {
    for (const provider of zcode?.[store]?.providers ?? []) {
      if (!byId.has(provider.id)) byId.set(provider.id, provider);
    }
  }

  const list = $("providers");
  list.textContent = "";
  for (const provider of byId.values()) {
    const item = document.createElement("li");
    const head = document.createElement("div");
    head.className = "provider-head";

    const name = document.createElement("strong");
    name.textContent = provider.label || provider.id;

    const tag = document.createElement("span");
    tag.className = `badge ${provider.viaBili ? "ok" : ""}`;
    tag.textContent = provider.viaBili
      ? provider.source === "auto"
        ? "自动接管"
        : "经 bili"
      : "直连";

    const code = document.createElement("code");
    code.textContent = provider.url || "—";

    head.append(name, tag);
    item.append(head, code);
    list.append(item);
  }

  const all = [...byId.values()];
  const count = $("providerCount");
  count.textContent = `${all.length} 个`;
  count.className = `badge ${all.length && all.every((p) => p.viaBili) ? "ok" : "bad"}`;
}

function render(status) {
  const bili = status?.bili ?? {};
  const zcode = status?.zcode ?? {};
  const up = Boolean(bili.ok);

  $("biliBadge").textContent = up ? "运行中" : bili.paused ? "已暂停" : "未运行";
  $("biliBadge").className = `badge ${up ? "ok" : "bad"}`;
  $("biliVersion").textContent = text(bili.version);
  $("biliPid").textContent = text(bili.pid);
  $("biliPort").textContent = text(bili.port);
  $("biliSource").textContent = bili.startedByPlugin ? "插件启动" : up ? "已有实例 / 用户启动" : "—";

  const legacy = zcode?.legacy;
  const personal = zcode?.personal;
  const routesOk = Boolean(legacy?.ok && personal?.ok && !legacy?.error && !personal?.error);
  $("zcodeBadge").textContent = routesOk ? "已接管" : "需检查";
  $("zcodeBadge").className = `badge ${routesOk ? "ok" : "bad"}`;
  $("legacyState").textContent = stateOf(legacy);
  $("personalState").textContent = stateOf(personal);
  $("lastTick").textContent = text(status?.lastTick);
  $("lastError").textContent = text(status?.lastError);
  renderProviders(zcode);
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function refresh() {
  try {
    const [status, log] = await Promise.all([
      jsonFetch("/api/status"),
      fetch("/api/logs", { cache: "no-store" }).then((r) => r.text()),
    ]);
    render(status);
    $("log").textContent = log || "暂无日志";
  } catch (error) {
    $("lastError").textContent = String(error.message || error);
  }
}

async function act(path) {
  try {
    await jsonFetch(path, { method: "POST" });
  } finally {
    await refresh();
  }
}

$("refresh").addEventListener("click", refresh);
$("repair").addEventListener("click", () => act("/api/repair"));
$("restart").addEventListener("click", () => act("/api/restart"));
$("stop").addEventListener("click", () => act("/api/stop"));
$("start").addEventListener("click", () => act("/api/start"));

refresh();
setInterval(refresh, 5000);
