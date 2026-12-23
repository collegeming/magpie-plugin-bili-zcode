/* bili for ZCode — status, session panel and manual compression. */
"use strict";

const $ = (id) => document.getElementById(id);
const compressing = new Set();
let lastSessions = null;
let noticeTimer = null;

function text(value) {
  return value == null || value === "" ? "—" : String(value);
}

function fmtTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n >= 10000) {
    const wan = n / 10000;
    return `${wan >= 100 ? wan.toFixed(0) : wan.toFixed(1)} 万`;
  }
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function setNotice(message, kind) {
  const node = $("notice");
  if (!node) return;
  node.hidden = !message;
  node.textContent = message || "";
  node.className = `notice${kind ? ` ${kind}` : ""}`;
  if (noticeTimer) clearTimeout(noticeTimer);
  if (message && kind !== "bad") {
    noticeTimer = setTimeout(() => {
      node.hidden = true;
    }, 15000);
  }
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

function renderSummary(sessions) {
  const summary = sessions?.summary ?? {};
  const enabled = Boolean(summary.enabled);
  const badge = $("summaryBadge");
  badge.textContent = enabled ? "已启用" : "未启用";
  badge.className = `badge ${enabled ? "ok" : "bad"}`;
  $("summaryTarget").textContent = enabled
    ? (summary.targets ?? []).join(", ") || "—"
    : "手动压缩时会自动启用";
}

function renderSessionRow(session) {
  const row = el("article", `session${session.needsCompress ? " attention" : ""}`);

  const main = el("div", "session-main");
  const title = el("div", "session-title", session.title || session.id);
  title.title = session.title || session.id;
  const meta = el("div", "session-meta");
  meta.append(el("code", "", session.id.slice(0, 8)));
  if (session.model) meta.append(el("span", "", session.model));
  if (session.live) meta.append(el("span", "live", "live"));
  if (session.blocks) meta.append(el("span", "muted", `已折 ${session.blocks} 块`));
  main.append(title, meta);

  const ctx = el("div", "session-context");
  const line = el("div", "ctx-line");
  line.append(el("strong", "", fmtTokens(session.contextTokens)));
  line.append(el("span", "muted", `/ ${fmtTokens(session.contextLimit)}`));
  if (session.usagePct != null) {
    line.append(el("span", "pct", `${session.usagePct}%`));
  }
  const bar = el("div", `bar${session.overThreshold ? " warn" : ""}`);
  const fill = el("span");
  fill.style.width = `${Math.max(0, Math.min(100, Number(session.usagePct) || 0))}%`;
  bar.append(fill);
  ctx.append(line, bar);
  if (session.contextSource) {
    ctx.append(el("div", "ctx-source", `来源 ${session.contextSource}`));
  }

  const side = el("div", "session-side");
  const ranges = el("div", "session-ranges");
  if (session.canCompress) {
    ranges.append(
      el(
        "span",
        `badge ${session.needsCompress ? "warn" : "ok"}`,
        `${session.compressibleCount} 段 · ${fmtTokens(session.compressibleTokens)}`,
      ),
    );
  } else {
    ranges.append(el("span", "badge", "无可压段"));
  }

  const button = el("button", "primary small", compressing.has(session.id) ? "压缩中…" : "压缩");
  button.type = "button";
  button.disabled = !session.canCompress || compressing.has(session.id);
  button.title = session.canCompress
    ? `压缩 ${session.compressibleCount} 段（约 ${fmtTokens(session.compressibleTokens)}）`
    : "当前没有可压缩段";
  button.addEventListener("click", () => compressSession(session.id));
  side.append(ranges, button);

  row.append(main, ctx, side);
  return row;
}

function renderSessions(sessions) {
  const holder = $("sessions");
  const rows = Array.isArray(sessions?.sessions) ? sessions.sessions : [];
  const flagged = rows.filter((session) => session.needsCompress).length;
  const badge = $("attentionBadge");
  badge.textContent = flagged ? `${flagged} 个建议压缩` : "无异常";
  badge.className = `badge ${flagged ? "warn" : "ok"}`;
  $("sessionsHint").textContent = `bili 最近处理的 ZCode 会话 · 上下文 ≥ ${fmtTokens(
    sessions?.warnTokens ?? 350000,
  )} 且仍有可压缩段时标记为建议压缩`;

  holder.textContent = "";
  if (!rows.length) {
    holder.append(el("p", "hint", sessions?.ok === false ? `读取会话失败：${sessions.error || "未知错误"}` : "暂无 ZCode 会话"));
    return;
  }
  for (const session of rows) holder.append(renderSessionRow(session));
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const body = await response.text();
  let value = null;
  try {
    value = body ? JSON.parse(body) : null;
  } catch {
    value = null;
  }
  if (!response.ok) {
    throw new Error(value?.error || `${response.status} ${response.statusText}`);
  }
  return value;
}

async function compressSession(sessionId) {
  if (compressing.has(sessionId)) return;
  compressing.add(sessionId);
  if (lastSessions) renderSessions(lastSessions);
  setNotice("正在生成摘要并压缩，最长约 4 分钟…", "");
  try {
    const result = await jsonFetch("/api/compress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    const firstLine = String(result?.result ?? "").split("\n")[0] || (result?.ok ? "压缩完成" : "未压缩");
    setNotice(firstLine, result?.outcome === "refused" ? "bad" : "ok");
  } catch (error) {
    setNotice(`压缩失败：${error.message || error}`, "bad");
  } finally {
    compressing.delete(sessionId);
    await refresh(true);
  }
}

async function refresh(forceSessions = false) {
  try {
    const [status, log, sessions] = await Promise.all([
      jsonFetch("/api/status"),
      fetch("/api/logs", { cache: "no-store" }).then((r) => r.text()),
      jsonFetch(`/api/sessions${forceSessions ? "?refresh=1" : ""}`),
    ]);
    render(status);
    lastSessions = sessions;
    renderSummary(sessions);
    renderSessions(sessions);
    $("log").textContent = log || "暂无日志";
  } catch (error) {
    $("lastError").textContent = String(error.message || error);
  }
}

async function act(path) {
  try {
    await jsonFetch(path, { method: "POST" });
  } catch (error) {
    setNotice(String(error.message || error), "bad");
  } finally {
    await refresh(true);
  }
}

$("refresh").addEventListener("click", () => refresh(true));
$("repair").addEventListener("click", () => act("/api/repair"));
$("restart").addEventListener("click", () => act("/api/restart"));
$("stop").addEventListener("click", () => act("/api/stop"));
$("start").addEventListener("click", () => act("/api/start"));

refresh();
setInterval(() => refresh(false), 5000);
