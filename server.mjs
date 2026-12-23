import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(HERE, "page");
const HOME = os.homedir();

const STATE_DIR =
  process.env.BILI_ZCODE_STATE_DIR ||
  path.join(HOME, ".local", "state", "magpie-bili-zcode");
const LOG_FILE = path.join(STATE_DIR, "plugin.log");
const DAEMON_LOG = path.join(STATE_DIR, "bili-daemon.out.log");
const STATUS_FILE = path.join(STATE_DIR, "status.json");
const PID_FILE = path.join(STATE_DIR, "bili.pid");
const BACKUP_DIR = path.join(STATE_DIR, "backups");
const DAEMON_CMD = path.join(STATE_DIR, "bili-daemon.cmd");

const LEGACY =
  process.env.BILI_ZCODE_LEGACY ||
  path.join(HOME, ".zcode", "v2", "config.json");
const PERSONAL =
  process.env.BILI_ZCODE_PERSONAL ||
  path.join(HOME, ".zcode", "v2", "provider_config.json");

// bili listens on this port; the plugin-owned proxies share one session dir.
const HUNG_KILL_MS = 6 * 60 * 1000; // longer than bili's own 300s event-loop watchdog
const PING_TIMEOUT_MS = 5000;
const TICK_MS = 15000;

// Session panel: sessions at or above this many context tokens are flagged
// when bili still has foldable ranges (i.e. it did not fold on its own).
const DEFAULT_WARN_TOKENS = 350000;
const DEFAULT_MAX_SESSIONS = 10;
const SESSIONS_TTL_MS = 8000;
const COMPRESS_TIMEOUT_MS = 260000; // bili's external summary budget is 240s
const DEFAULT_SUMMARY_MODEL = "auto/deepseek-v4.1-flash";
const SUMMARY_CREDENTIAL_REF = "magpie";
const SUMMARY_CREDENTIAL_VALUE = "magpie-local";

// Known providers keep their labels. Any other loopback provider is picked up
// by auto-discovery unless it is listed in excludeProviders.
const DEFAULT_PROVIDERS = [
  {
    id: "72a465f3-d907-47d1-891e-2f605f948d79",
    label: "CPA",
    direct: "http://localhost:8317/v1",
  },
  {
    id: "c1b6f732-024d-5847-a2ed-1d333ef1f971",
    label: "CPA-Free",
    direct: "http://localhost:8317/v1",
  },
  {
    id: "magpie",
    label: "magpie",
    direct: "http://127.0.0.1:3425",
  },
];

const BILI_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/bili\//i;
const LOOPBACK_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const PAGE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self' http://127.0.0.1:* http://localhost:*; " +
  "frame-ancestors * wails: http://wails.localhost https://wails.localhost";

const runtime = {
  options: {},
  biliPort: 8787,
  prefix: "http://127.0.0.1:8787/bili/",
  healthUrl: "http://127.0.0.1:8787/__bili/health",
  lastHealth: null,
  lastPatch: null,
  lastTick: "",
  lastError: "",
  startedByPlugin: false,
  paused: false,
  hangSince: 0,
  server: null,
};

const ring = [];
let ticking = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`, "utf8");
  } catch {
    // the log is best effort
  }
  ring.push(line);
  while (ring.length > 300) ring.shift();
  console.log(`[bili-zcode] ${message}`);
}

function readJson(file) {
  let text = fs.readFileSync(file, "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text);
}

function writeJson(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  let last;
  for (let i = 0; i < 6; i++) {
    try {
      fs.writeFileSync(file, text, "utf8");
      return;
    } catch (error) {
      last = error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
  throw last;
}

function backupOnce(file) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const to = path.join(BACKUP_DIR, `${path.basename(file)}.before`);
  if (!fs.existsSync(to)) fs.copyFileSync(file, to);
}

function isLoopback(value) {
  return typeof value === "string" && LOOPBACK_RE.test(value);
}

// A provider that already points at bili's own origin (without /bili/) must
// not be wrapped again: that would make bili proxy itself in a loop.
function isBiliEndpoint(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
      return false;
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return port === runtime.biliPort;
  } catch {
    return false;
  }
}

function optionArray(name) {
  const raw = runtime.options?.[name];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function optionBool(name, fallback) {
  const value = runtime.options?.[name];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value !== "false" && value !== "0";
  return fallback;
}

function excludedIds() {
  return new Set(optionArray("excludeProviders"));
}

function explicitRoutes() {
  const byId = new Map(DEFAULT_PROVIDERS.map((route) => [route.id, { ...route }]));
  for (const item of optionArray("providers")) {
    if (typeof item === "string") {
      if (!byId.has(item)) byId.set(item, { id: item, label: item });
    } else if (item && typeof item.id === "string") {
      byId.set(item.id, { ...(byId.get(item.id) ?? {}), ...item });
    }
  }
  const exclude = excludedIds();
  return [...byId.values()].filter((route) => !exclude.has(route.id));
}

function legacyTargets(value) {
  const targets = new Map(explicitRoutes().map((route) => [route.id, route]));
  if (optionBool("autoProviders", true)) {
    const excluded = excludedIds();
    for (const [id, provider] of Object.entries(value?.provider ?? {})) {
      if (excluded.has(id)) continue;
      if (!targets.has(id)) {
        targets.set(id, { id, label: provider?.name || id, auto: true });
      }
    }
  }
  return [...targets.values()];
}

function personalTargets(value) {
  const targets = new Map(explicitRoutes().map((route) => [route.id, route]));
  if (optionBool("autoProviders", true)) {
    const excluded = excludedIds();
    for (const rule of value?.config?.providerConfigRules?.providerRules ?? []) {
      const id = rule?.providerId;
      if (typeof id !== "string" || excluded.has(id)) continue;
      if (!targets.has(id)) {
        targets.set(id, { id, label: rule?.name || id, auto: true });
      }
    }
  }
  return [...targets.values()];
}

function throughBili(value, route) {
  if (typeof value !== "string") return value;
  if (BILI_URL_RE.test(value)) return value;
  if (isBiliEndpoint(value)) return value;
  if (route?.direct && value === route.direct) return runtime.prefix + value;
  if (optionBool("autoProviders", true) && isLoopback(value)) {
    return runtime.prefix + value;
  }
  return value;
}

// Wire mode: the proxy injects its own tool surface into requests. A stale
// x-bili-plugin header would put it into plugin mode instead (which suppresses
// that injection and depends on the MCP tools this plugin intentionally drops).
function stripPluginHeader(holder) {
  const headers = holder?.headers;
  if (!headers || typeof headers !== "object") return false;
  if (!("x-bili-plugin" in headers)) return false;
  delete headers["x-bili-plugin"];
  return true;
}

function patchLegacy(value) {
  let changed = false;
  const providers = [];
  for (const route of legacyTargets(value)) {
    const provider = value?.provider?.[route.id];
    if (!provider?.options) continue;
    const before = provider.options.baseURL;
    const after = throughBili(before, route);
    const viaBili = BILI_URL_RE.test(after);
    if (after !== before) {
      provider.options.baseURL = after;
      changed = true;
    }
    if (viaBili && stripPluginHeader(provider.options)) changed = true;
    if (!route.auto || viaBili) {
      providers.push({
        id: route.id,
        label: route.label ?? provider.name ?? route.id,
        url: after ?? "",
        viaBili,
        source: route.auto ? "auto" : "explicit",
      });
    }
  }
  return { changed, providers };
}

function patchPersonal(value) {
  let changed = false;
  const providers = [];
  const rules = value?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { changed, providers };
  for (const route of personalTargets(value)) {
    const rule = rules.find((row) => row?.providerId === route.id);
    const api = rule?.config?.api;
    if (!api) continue;
    const before = api.baseUrl;
    const after = throughBili(before, route);
    const viaBili = BILI_URL_RE.test(after);
    if (after !== before) {
      api.baseUrl = after;
      changed = true;
    }
    if (viaBili && stripPluginHeader(api)) changed = true;
    if (!route.auto || viaBili) {
      providers.push({
        id: route.id,
        label: route.label ?? rule?.name ?? route.id,
        url: after ?? "",
        viaBili,
        source: route.auto ? "auto" : "explicit",
      });
    }
  }
  return { changed, providers };
}

function applyZCode() {
  const result = {};
  for (const [kind, file, patch] of [
    ["legacy", LEGACY, patchLegacy],
    ["personal", PERSONAL, patchPersonal],
  ]) {
    const row = { file, ok: false, patched: false, error: "", providers: [] };
    try {
      if (!fs.existsSync(file)) {
        row.error = "missing";
      } else {
        const value = readJson(file);
        const outcome = patch(value);
        if (outcome.changed) {
          backupOnce(file);
          writeJson(file, value);
        }
        row.ok = true;
        row.patched = outcome.changed;
        row.providers = outcome.providers;
      }
    } catch (error) {
      row.error = String(error?.message ?? error);
      log(`[zcode] ${kind}: ${row.error}`);
    }
    result[kind] = row;
  }
  return result;
}

async function health(timeout = PING_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(runtime.healthUrl, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) return null;
    const value = await response.json();
    return value?.ok === true ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function biliOrigin() {
  return `http://127.0.0.1:${runtime.biliPort}`;
}

async function biliJson(pathname, { method = "GET", body, timeout = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${biliOrigin()}${pathname}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await response.text();
    let value = null;
    try {
      value = text ? JSON.parse(text) : null;
    } catch {
      value = null;
    }
    if (!response.ok) {
      const error = new Error(value?.error || value?.message || `HTTP ${response.status}`);
      error.status = response.status;
      error.body = value;
      throw error;
    }
    return value;
  } finally {
    clearTimeout(timer);
  }
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function warnTokens() {
  const value = Number(runtime.options?.warnContextTokens ?? process.env.BILI_ZCODE_WARN_TOKENS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WARN_TOKENS;
}

function maxSessions() {
  const value = Number(runtime.options?.maxSessions ?? process.env.BILI_ZCODE_MAX_SESSIONS);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_SESSIONS;
}

// bili's own ZCode sessions use clientHint "zcode"; older rows recorded the
// full client string ("ZCode/4.2.1 ai-sdk/...").
function isZcodeSession(session) {
  const hint = String(session?.clientHint || "");
  return hint === "zcode" || hint.startsWith("ZCode/");
}

function magpieGateway() {
  const configured = runtime.options?.magpieGateway ?? process.env.BILI_ZCODE_MAGPIE_GATEWAY;
  if (typeof configured === "string" && configured.trim()) return configured.trim().replace(/\/+$/, "");
  try {
    const gateway = readJson(path.join(HOME, ".config", "magpie", "gateway.json"));
    if (typeof gateway?.addr === "string" && gateway.addr.trim()) {
      return `http://${gateway.addr.trim()}`;
    }
  } catch {
    // fall back to the default gateway address
  }
  return "http://127.0.0.1:3425";
}

const sessionsCache = {
  at: 0,
  data: null,
  loading: null,
};

async function loadSessionsSnapshot() {
  const limit = maxSessions();
  const threshold = warnTokens();
  const [sessionsResponse, config] = await Promise.all([
    biliJson("/__bili/sessions", { timeout: 10000 }),
    biliJson("/__bili/config", { timeout: 8000 }).catch(() => null),
  ]);
  const all = Array.isArray(sessionsResponse?.sessions) ? sessionsResponse.sessions : [];
  const zcode = all
    .filter(isZcodeSession)
    .sort((a, b) => Date.parse(b.lastSeen || 0) - Date.parse(a.lastSeen || 0))
    .slice(0, limit);

  const rows = await Promise.all(
    zcode.map(async (session) => {
      let detail = null;
      let statusError = "";
      try {
        detail = await biliJson(
          `/__bili/plugin/status?conversationId=${encodeURIComponent(session.id)}`,
          { timeout: 6000 },
        );
      } catch (error) {
        statusError = String(error?.message ?? error);
      }
      const ranges = (Array.isArray(detail?.compressibleRanges) ? detail.compressibleRanges : [])
        .filter((range) => range && range.startRef && range.endRef)
        .map((range) => ({
          startRef: String(range.startRef),
          endRef: String(range.endRef),
          count: Number(range.count) || 0,
          tokens: Number(range.tokens) || 0,
          chars: Number(range.chars) || 0,
        }));
      const contextTokens = Math.round(Number(detail?.contextTokens ?? session.contextTokens) || 0);
      const contextLimit = Math.round(Number(detail?.contextLimit ?? session.contextWindow) || 0) || null;
      const blocks = Number(
        Array.isArray(detail?.blocks) ? detail.blocks.length : (session.blocks ?? 0),
      ) || 0;
      const compressibleTokens = Math.round(ranges.reduce((sum, range) => sum + range.tokens, 0));
      return {
        id: session.id,
        title: session.title || detail?.label || session.id,
        model: detail?.model || session.model || "",
        live: Boolean(session.live),
        lastSeen: session.lastSeen || null,
        contextTokens,
        contextLimit,
        usagePct: contextLimit ? Math.round((contextTokens / contextLimit) * 1000) / 10 : null,
        contextSource: detail?.contextTokensSource || session.contextTokensSource || "",
        blocks,
        compressibleCount: ranges.length,
        compressibleTokens,
        ranges,
        overThreshold: contextTokens >= threshold,
        canCompress: ranges.length > 0 && compressibleTokens > 0,
        needsCompress: contextTokens >= threshold && ranges.length > 0 && compressibleTokens > 0,
        statusError,
      };
    }),
  );

  const external = config?.compress?.externalSummary;
  const credentials = config?.externalSummaryCredentialStatus ?? {};
  const summary = {
    enabled: external?.enabled === true && Array.isArray(external?.targets) && external.targets.length > 0,
    targets: Array.isArray(external?.targets) ? external.targets : [],
    credentialsOk: Object.values(credentials).every((value) => value === "configured"),
  };
  return {
    at: new Date().toISOString(),
    warnTokens: threshold,
    summary,
    sessions: rows,
  };
}

async function sessionsSnapshot(force = false) {
  if (!force && sessionsCache.data && Date.now() - sessionsCache.at < SESSIONS_TTL_MS) {
    return sessionsCache.data;
  }
  if (sessionsCache.loading) return sessionsCache.loading;
  sessionsCache.loading = loadSessionsSnapshot()
    .then((data) => {
      sessionsCache.at = Date.now();
      sessionsCache.data = data;
      return data;
    })
    .finally(() => {
      sessionsCache.loading = null;
    });
  return sessionsCache.loading;
}

function invalidateSessions() {
  sessionsCache.at = 0;
}

async function ensureExternalSummary() {
  const config = await biliJson("/__bili/config", { timeout: 8000 });
  const current = config?.compress?.externalSummary;
  if (current?.enabled === true && Array.isArray(current.targets) && current.targets.length > 0) {
    return { enabled: true, targets: current.targets, changed: false };
  }
  const pathCfg = config?.path;
  if (!pathCfg) throw new Error("bili 未返回配置文件路径");
  let next;
  try {
    next = JSON.parse(config?.raw || "{}");
  } catch {
    throw new Error("无法解析 bili 配置文件");
  }
  if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error("bili 配置不是对象");

  const gateway = magpieGateway();
  const model = String(
    runtime.options?.summaryModel ?? process.env.BILI_ZCODE_SUMMARY_MODEL ?? DEFAULT_SUMMARY_MODEL,
  ).trim();
  let contextWindow = 1048576;
  let outputTokens = 32768;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(`${gateway}/v1/models`, { signal: controller.signal, cache: "no-store" });
      if (response.ok) {
        const payload = await response.json();
        const hit = (payload?.data ?? []).find((item) => item?.id === model);
        if (hit) {
          if (Number(hit.context_length) > 0) contextWindow = Number(hit.context_length);
          if (Number(hit.max_output_tokens) > 0) {
            outputTokens = Math.min(Number(hit.max_output_tokens), 131072);
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // the model may still answer; use defaults
  }

  if (!next.providers || typeof next.providers !== "object" || Array.isArray(next.providers)) {
    next.providers = {};
  }
  let recipe = next.providers[SUMMARY_CREDENTIAL_REF];
  if (!recipe || typeof recipe !== "object" || Array.isArray(recipe)) {
    recipe = {
      baseUrl: `${gateway}/v1`,
      api: "openai",
      credentialRef: SUMMARY_CREDENTIAL_REF,
      models: {},
    };
    next.providers[SUMMARY_CREDENTIAL_REF] = recipe;
  }
  if (!recipe.credentialRef && !recipe.apiKeyEnv) {
    throw new Error("bili 配置里的 providers.magpie 缺少凭据引用");
  }
  if (!recipe.models || typeof recipe.models !== "object" || Array.isArray(recipe.models)) {
    recipe.models = {};
  }
  if (!recipe.models[model]) {
    recipe.models[model] = { contextWindow, outputTokens };
  }

  if (!next.compress || typeof next.compress !== "object" || Array.isArray(next.compress)) {
    next.compress = {};
  }
  const previous = next.compress.externalSummary;
  next.compress.externalSummary = {
    ...(previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {}),
    enabled: true,
    targets: [`${SUMMARY_CREDENTIAL_REF}/${model}`],
    budget:
      previous?.budget && typeof previous.budget === "object"
        ? previous.budget
        : { totalTimeoutMs: 240000, targetTimeoutMs: 120000 },
  };

  try {
    const backup = `${pathCfg}.bak-before-plugin-summary-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    if (fs.existsSync(pathCfg)) fs.copyFileSync(pathCfg, backup);
  } catch {
    // a failed backup must not block enabling
  }
  await biliJson("/__bili/config", {
    method: "PUT",
    body: { file: JSON.stringify(next, null, 2) },
    timeout: 15000,
  });

  if (recipe.credentialRef) {
    const credFile = `${pathCfg}.summary-credentials.json`;
    let creds = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(credFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) creds = parsed;
    } catch {
      creds = {};
    }
    if (!creds[recipe.credentialRef]) creds[recipe.credentialRef] = SUMMARY_CREDENTIAL_VALUE;
    fs.mkdirSync(path.dirname(credFile), { recursive: true });
    fs.writeFileSync(credFile, JSON.stringify(creds), "utf8");
  }

  await biliJson("/__bili/config/reload", { method: "POST", body: {}, timeout: 15000 }).catch(() => {});
  const after = await biliJson("/__bili/config", { timeout: 8000 });
  const enabled =
    after?.compress?.externalSummary?.enabled === true &&
    Array.isArray(after?.compress?.externalSummary?.targets) &&
    after.compress.externalSummary.targets.length > 0;
  log(`external summary ${enabled ? "enabled" : "still disabled"} via ${gateway} (${model})`);
  return {
    enabled,
    targets: after?.compress?.externalSummary?.targets ?? [],
    changed: true,
  };
}

async function compressSession(sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]{6,80}$/.test(sessionId)) {
    const error = new Error("无效的会话 ID");
    error.status = 400;
    throw error;
  }
  if (!(await health())) {
    const current = await ensureHealthyBili();
    if (!current) {
      const error = new Error("bili 未运行");
      error.status = 503;
      throw error;
    }
  }
  const summary = await ensureExternalSummary();
  if (!summary.enabled) {
    const error = new Error("bili 未启用外部摘要模型，无法自动生成摘要");
    error.status = 409;
    throw error;
  }
  const detail = await biliJson(
    `/__bili/plugin/status?conversationId=${encodeURIComponent(sessionId)}`,
    { timeout: 15000 },
  );
  const ranges = (Array.isArray(detail?.compressibleRanges) ? detail.compressibleRanges : []).filter(
    (range) => range && range.startRef && range.endRef,
  );
  if (!ranges.length) {
    const error = new Error("这个会话目前没有可压缩段");
    error.status = 409;
    throw error;
  }
  const content = JSON.stringify(ranges.map((range) => ({ startId: range.startRef, endId: range.endRef })));
  const result = await biliJson("/__bili/plugin/tool", {
    method: "POST",
    body: { conversationId: sessionId, tool: "compress", args: { content } },
    timeout: COMPRESS_TIMEOUT_MS,
  });
  log(
    `manual compress ${sessionId.slice(0, 8)}: ${result?.outcome ?? result?.ok ?? "?"} blocks=${result?.blocksCreated ?? "?"} ranges=${ranges.length}`,
  );
  invalidateSessions();
  return { ...result, ranges: ranges.length, summaryTargets: summary.targets };
}

function portOpen(port, timeout = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function resolveBili() {
  const options = runtime.options ?? {};
  const candidates = [];
  if (options.biliNode && options.biliEntry) {
    candidates.push([options.biliNode, options.biliEntry]);
  }
  if (process.env.BILI_ZCODE_NODE && process.env.BILI_ZCODE_ENTRY) {
    candidates.push([process.env.BILI_ZCODE_NODE, process.env.BILI_ZCODE_ENTRY]);
  }
  const root = path.join(HOME, "AppData", "Local", "mise", "installs", "node");
  try {
    for (const dir of fs.readdirSync(root).sort().reverse()) {
      candidates.push([
        path.join(root, dir, "node.exe"),
        path.join(root, dir, "node_modules", "billion-context", "dist", "index.js"),
      ]);
    }
  } catch {
    // no mise node
  }
  if (process.env.APPDATA) {
    candidates.push([
      path.join(process.env.APPDATA, "npm", "node.exe"),
      path.join(process.env.APPDATA, "npm", "node_modules", "billion-context", "dist", "index.js"),
    ]);
  }
  for (const [node, entry] of candidates) {
    if (fs.existsSync(node) && fs.existsSync(entry)) return { node, entry };
  }
  const shim = path.join(HOME, ".local", "bili-shim", "bili.cmd");
  if (fs.existsSync(shim)) return { shim };
  throw new Error("billion-context not found: no node+dist and no bili shim");
}

function writeDaemonCmd(bili) {
  // WMI Win32_Process.Create runs children in the service environment (SYSTEM
  // profile paths), so the launcher restores the user profile before exec.
  const launchedBy = bili.node
    ? `"${bili.node}" "${bili.entry}" start --port ${runtime.biliPort}`
    : `"${process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe"}" /d /s /c "${bili.shim}" start --port ${runtime.biliPort}`;
  const lines = [
    "@echo off",
    "@rem Launched via WMI Win32_Process.Create by the magpie bili-zcode plugin.",
    "@rem Restore the user profile: WMI children inherit the service environment.",
    `set "USERPROFILE=${HOME}"`,
    `set "HOME=${HOME}"`,
    `set "HOMEDRIVE=${path.parse(HOME).root.replace(/\\+$/, "")}"`,
    `set "HOMEPATH=${HOME.slice(2)}"`,
    `set "USERNAME=${os.userInfo().username}"`,
    `set "APPDATA=${path.join(HOME, "AppData", "Roaming")}"`,
    `set "LOCALAPPDATA=${path.join(HOME, "AppData", "Local")}"`,
    `set "TEMP=${path.join(HOME, "AppData", "Local", "Temp")}"`,
    `set "TMP=${path.join(HOME, "AppData", "Local", "Temp")}"`,
    `${launchedBy} >> "${DAEMON_LOG}" 2>&1`,
    "",
  ];
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(DAEMON_CMD, lines.join("\r\n"), "utf8");
  return DAEMON_CMD;
}

function wmiCreate(commandLine) {
  // Win32_Process.Create spawns the process from the WMI provider host, so it
  // does NOT inherit magpie-bun's job object: a plugin-host restart no longer
  // takes bili down with it.
  const escaped = commandLine.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root/cimv2 -ClientOnly -Property @{ShowWindow=[uint16]0}",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${escaped}'; ProcessStartupInformation=$si}`,
    "if ($r.ReturnValue -ne 0) { throw \"Win32_Process.Create rc=$($r.ReturnValue)\" }",
    "[Console]::Out.Write($r.ProcessId)",
  ].join("; ");
  return new Promise((resolve, reject) => {
    const ps = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const child = spawn(
      ps,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) return reject(new Error(`powershell exit ${code}`));
      const pid = Number(out.trim());
      if (!Number.isFinite(pid) || pid <= 0) return reject(new Error("win32 process create returned no pid"));
      resolve(pid);
    });
  });
}

async function startBili() {
  const bili = resolveBili();
  const cmd = writeDaemonCmd(bili);
  const comspec = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
  // The wrapper cmd stays alive for bili's lifetime; WMI's ShowWindow=0 in
  // wmiCreate keeps that console window hidden instead of opening Terminal.
  const commandLine = `${comspec} /d /c "${cmd}"`;
  let pid = 0;
  let via = "wmi";
  try {
    pid = await wmiCreate(commandLine);
  } catch (error) {
    // Fall back to a direct child spawn: worse lifecycle (dies with the host)
    // but keeps the proxy supervised if WMI is unavailable.
    log(`WMI launch failed (${error instanceof Error ? error.message : String(error)}); falling back to direct spawn`);
    via = "direct";
    const out = fs.openSync(LOG_FILE, "a");
    const child = spawn(comspec, ["/d", "/c", cmd], {
      windowsHide: true,
      detached: true,
      stdio: ["ignore", out, out],
    });
    child.on("error", (err) => log(`bili spawn error: ${err.message}`));
    child.unref();
    try {
      fs.closeSync(out);
    } catch {
      // inherited by the child
    }
    pid = child.pid || 0;
  }
  if (pid) {
    fs.writeFileSync(PID_FILE, String(pid), "utf8");
    runtime.startedByPlugin = true;
  }
  log(`started bili pid=${pid || "?"} via ${via} (${bili.node ? "node" : bili.shim})`);
  return pid;
}

async function waitHealthy(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await health()) return true;
    await sleep(500);
  }
  return false;
}

function readPid() {
  try {
    return Number(fs.readFileSync(PID_FILE, "utf8").trim()) || null;
  } catch {
    return null;
  }
}

function proxyOriginPid() {
  try {
    const raw = readJson(path.join(HOME, ".local", "state", "billion-context", "proxy-origin"));
    const pid = Number(raw?.pid);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function killPid(pid) {
  return new Promise((resolve) => {
    const child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("exit", resolve);
    child.once("error", resolve);
  });
}

async function ensureHealthyBili() {
  let current = await health();
  if (current) {
    runtime.hangSince = 0;
    return current;
  }
  if (await portOpen(runtime.biliPort)) {
    // Something is listening but not answering. It may be bili busy folding a
    // large session (its own event-loop watchdog exits after 300s of block);
    // give it longer than that before taking it down.
    if (!runtime.hangSince) runtime.hangSince = Date.now();
    const hungMs = Date.now() - runtime.hangSince;
    if (hungMs < HUNG_KILL_MS) {
      const message = `8787 is occupied but health did not answer (${Math.round(hungMs / 1000)}s); leaving it alone`;
      log(message);
      runtime.lastError = message;
      return null;
    }
    const pid = readPid() ?? proxyOriginPid();
    log(`8787 unhealthy for ${Math.round(hungMs / 1000)}s — killing stale pid ${pid ?? "?"} and restarting`);
    if (pid) await killPid(pid);
    await sleep(1000);
    runtime.hangSince = 0;
    const recovered = await health();
    if (recovered) return recovered;
    if (await portOpen(runtime.biliPort)) {
      const message = "8787 still occupied after kill; leaving it alone";
      log(message);
      runtime.lastError = message;
      return null;
    }
  }
  runtime.hangSince = 0;
  log("bili is down; starting");
  await startBili();
  if (!(await waitHealthy(20000))) {
    throw new Error("bili did not answer within 20s");
  }
  return await health();
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    if (runtime.paused) {
      runtime.lastTick = new Date().toISOString();
      writeStatus();
      return;
    }
    const current = await ensureHealthyBili();
    if (!current) {
      runtime.lastTick = new Date().toISOString();
      writeStatus();
      return;
    }
    runtime.lastHealth = current;
    if (current?.pid) {
      fs.writeFileSync(PID_FILE, String(current.pid), "utf8");
    }
    runtime.lastError = "";
    if (optionBool("patchZCode", true)) {
      runtime.lastPatch = applyZCode();
    }
    runtime.lastTick = new Date().toISOString();
    writeStatus();
  } catch (error) {
    runtime.lastError = String(error?.message ?? error);
    log(`tick failed: ${runtime.lastError}`);
    writeStatus();
  } finally {
    ticking = false;
  }
}

function status() {
  return {
    ok: !runtime.lastError,
    bili: {
      ok: Boolean(runtime.lastHealth),
      version: runtime.lastHealth?.version ?? "",
      pid: runtime.lastHealth?.pid ?? null,
      port: runtime.biliPort,
      startedByPlugin: runtime.startedByPlugin,
      paused: runtime.paused,
    },
    zcode: runtime.lastPatch,
    lastTick: runtime.lastTick,
    lastError: runtime.lastError,
    logFile: LOG_FILE,
  };
}

function writeStatus() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATUS_FILE, `${JSON.stringify(status(), null, 2)}\n`, "utf8");
  } catch {
    // status is best effort
  }
}

async function stopBili() {
  runtime.paused = true;
  if (!runtime.startedByPlugin) {
    log("stop requested, but this plugin did not start bili; not killing it");
    writeStatus();
    return;
  }
  const pid = runtime.lastHealth?.pid ?? readPid();
  if (!pid) {
    log("stop requested; no pid");
    writeStatus();
    return;
  }
  await killPid(pid);
  runtime.lastHealth = null;
  runtime.lastTick = new Date().toISOString();
  log(`stopped bili pid=${pid}`);
  writeStatus();
}

async function restartBili() {
  const pid = runtime.lastHealth?.pid ?? readPid();
  runtime.paused = false;
  if (pid) {
    await killPid(pid);
    await sleep(1000);
  }
  runtime.lastHealth = null;
  await tick();
}

function headers(res, type, code = 200) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(code, { "Content-Type": type });
}

function sendJson(res, value, code = 200) {
  headers(res, "application/json; charset=utf-8", code);
  res.end(JSON.stringify(value, null, 2));
}

function sendText(res, value, code = 200) {
  headers(res, "text/plain; charset=utf-8", code);
  res.end(value);
}

function sendFile(res, file, type) {
  try {
    const body = fs.readFileSync(file);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Security-Policy": PAGE_CSP,
    });
    res.end(body);
  } catch {
    sendText(res, "not found", 404);
  }
}

// The plugin web server must never reject: magpie treats a throw from the page
// service as a failed plugin load. A busy port (zombie host still holding the
// previous listener) is retried instead of crashing the host.
function bindWithRetry(server, port) {
  let attempt = 0;
  let logged = false;
  const maxAttempts = 40;
  const tryListen = () => {
    attempt += 1;
    const onError = (error) => {
      server.removeListener("error", onError);
      if (error?.code === "EADDRINUSE" && attempt < maxAttempts) {
        const delay = Math.min(1500 + attempt * 500, 8000);
        log(`port ${port} busy (attempt ${attempt}/${maxAttempts}); retrying in ${delay}ms`);
        setTimeout(tryListen, delay);
        return;
      }
      log(`port ${port} unavailable (${error?.code ?? error}) — page server disabled, supervision continues`);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const actual = server.address().port;
      runtime.server = server;
      if (!logged) {
        logged = true;
        log(`listening on 127.0.0.1:${actual}`);
      }
    });
  };
  tryListen();
}

export function startServer({ port = 3418, options = {} } = {}) {
  runtime.options = options ?? {};
  runtime.biliPort =
    Number(options?.biliPort) ||
    Number(process.env.BILI_ZCODE_PORT) ||
    8787;
  runtime.prefix = `http://127.0.0.1:${runtime.biliPort}/bili/`;
  runtime.healthUrl = `http://127.0.0.1:${runtime.biliPort}/__bili/health`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      headers(res, "text/plain; charset=utf-8", 204);
      res.end();
      return;
    }
    if (url.pathname === "/api/status") {
      sendJson(res, status());
      return;
    }
    if (url.pathname === "/api/logs") {
      sendText(res, ring.join("\n"));
      return;
    }
    if (url.pathname === "/api/sessions") {
      try {
        const snapshot = await sessionsSnapshot(url.searchParams.get("refresh") === "1");
        sendJson(res, { ok: true, ...snapshot });
      } catch (error) {
        sendJson(res, {
          ok: false,
          error: String(error?.message ?? error),
          sessions: [],
          summary: { enabled: false, targets: [], credentialsOk: false },
        });
      }
      return;
    }
    if (url.pathname === "/api/compress" && req.method === "POST") {
      try {
        const body = await readBody(req);
        const result = await compressSession(body?.sessionId);
        sendJson(res, { ok: true, ...result });
      } catch (error) {
        sendJson(res, { ok: false, error: String(error?.message ?? error) }, error?.status || 500);
      }
      return;
    }
    if (url.pathname === "/api/repair" && req.method === "POST") {
      runtime.lastPatch = applyZCode();
      runtime.lastTick = new Date().toISOString();
      writeStatus();
      sendJson(res, runtime.lastPatch);
      return;
    }
    if (url.pathname === "/api/restart" && req.method === "POST") {
      await restartBili();
      sendJson(res, status());
      return;
    }
    if (url.pathname === "/api/stop" && req.method === "POST") {
      await stopBili();
      sendJson(res, status());
      return;
    }
    if (url.pathname === "/api/start" && req.method === "POST") {
      runtime.paused = false;
      await tick();
      sendJson(res, status());
      return;
    }
    if (url.pathname === "/" || url.pathname === "/app.html") {
      sendFile(res, path.join(PAGE_DIR, "app.html"), "text/html; charset=utf-8");
      return;
    }
    if (url.pathname === "/app.js") {
      sendFile(res, path.join(PAGE_DIR, "app.js"), "text/javascript; charset=utf-8");
      return;
    }
    if (url.pathname === "/style.css") {
      sendFile(res, path.join(PAGE_DIR, "style.css"), "text/css; charset=utf-8");
      return;
    }
    if (url.pathname === "/icon.svg") {
      sendFile(res, path.join(PAGE_DIR, "icon.svg"), "image/svg+xml");
      return;
    }
    sendText(res, "not found", 404);
  });

  // Supervision starts immediately; the page server binds in the background so
  // a busy port can never take the plugin (and bili) down with it.
  tick();
  const timer = setInterval(tick, Number(options?.pollMs) || TICK_MS);
  bindWithRetry(server, port);

  return Promise.resolve({
    port,
    close() {
      clearInterval(timer);
      server.close();
    },
  });
}
