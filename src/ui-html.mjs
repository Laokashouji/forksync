// Single-file zero-dependency HTML/CSS/JS dashboard served by `forksync ui`.

export function renderUiHtml({ csrfToken }) {
  const safeToken = String(csrfToken).replace(/[^a-f0-9]/gi, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="forksync-token" content="${safeToken}" />
<title>forksync · 上游同步控制台</title>
<style>
  :root {
    --bg: #f4f6f9;
    --surface: #ffffff;
    --surface-2: #f8fafc;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --text: #0f172a;
    --muted: #64748b;
    --primary: #2563eb;
    --primary-hover: #1d4ed8;
    --primary-soft: rgba(37, 99, 235, 0.1);
    --green: #15803d;
    --green-bg: #dcfce7;
    --amber: #b45309;
    --amber-bg: #fef3c7;
    --red: #b91c1c;
    --red-bg: #fee2e2;
    --blue: #1d4ed8;
    --blue-bg: #dbeafe;
    --gray: #475569;
    --gray-bg: #e2e8f0;
    --purple: #6d28d9;
    --purple-bg: #ede9fe;
    --code-bg: #0f172a;
    --code-fg: #e2e8f0;
    --radius: 12px;
    --shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
  }
  [data-theme="dark"] {
    --bg: #0b1120;
    --surface: #111827;
    --surface-2: #1e293b;
    --border: #243045;
    --border-strong: #334155;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --primary: #3b82f6;
    --primary-hover: #60a5fa;
    --primary-soft: rgba(59, 130, 246, 0.18);
    --green: #4ade80;
    --green-bg: rgba(34, 197, 94, 0.16);
    --amber: #fbbf24;
    --amber-bg: rgba(245, 158, 11, 0.16);
    --red: #f87171;
    --red-bg: rgba(239, 68, 68, 0.16);
    --blue: #60a5fa;
    --blue-bg: rgba(59, 130, 246, 0.18);
    --gray: #cbd5e1;
    --gray-bg: rgba(148, 163, 184, 0.18);
    --purple: #c4b5fd;
    --purple-bg: rgba(139, 92, 246, 0.2);
    --code-bg: #020617;
    --code-fg: #e2e8f0;
    --shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif;
  }
  code, pre, textarea.code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 20px 20px 48px; }
  header {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; flex-wrap: wrap; margin-bottom: 18px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo {
    width: 36px; height: 36px; border-radius: 10px;
    background: linear-gradient(135deg, #2563eb, #0ea5e9);
    color: #fff; font-weight: 700; display: grid; place-items: center; font-size: 16px;
  }
  .brand h1 { margin: 0; font-size: 19px; letter-spacing: -0.01em; }
  .brand p { margin: 0; font-size: 12px; color: var(--muted); }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

  button, .btn {
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--text);
    padding: 7px 13px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
    transition: background 0.12s, border-color 0.12s, opacity 0.12s;
  }
  button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--primary); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  button.primary { background: var(--primary); color: #fff; border-color: var(--primary); }
  button.primary:hover:not(:disabled) { background: var(--primary-hover); }
  button.danger { color: var(--red); border-color: rgba(185, 28, 28, 0.35); }
  button.danger:hover:not(:disabled) { background: var(--red-bg); }
  button.sm { padding: 4px 10px; font-size: 12px; border-radius: 6px; }

  .tabs {
    display: flex; gap: 6px; border-bottom: 1px solid var(--border);
    margin-bottom: 20px; overflow-x: auto;
  }
  .tab {
    border: none; border-bottom: 2px solid transparent;
    background: transparent; color: var(--muted);
    padding: 10px 16px; border-radius: 0; font-weight: 600; font-size: 13.5px;
  }
  .tab:hover { color: var(--text); background: transparent; border-color: transparent; }
  .tab.active { color: var(--primary); border-bottom-color: var(--primary); }
  .tab .badge {
    font-size: 11px; padding: 1px 6px; border-radius: 999px;
    background: var(--gray-bg); color: var(--gray);
  }
  .tab .badge.warn { background: var(--amber-bg); color: var(--amber); }

  .panel { display: none; }
  .panel.active { display: block; }

  .stats {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 12px; margin-bottom: 18px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px 18px;
    box-shadow: var(--shadow);
  }
  .stat-label { font-size: 12px; color: var(--muted); }
  .stat-value { font-size: 24px; font-weight: 700; margin-top: 4px; }
  .stat-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }

  .repo-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
    gap: 14px; margin-bottom: 18px;
  }
  @media (max-width: 520px) { .repo-grid { grid-template-columns: 1fr; } }
  .repo-head {
    display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;
  }
  .repo-title { font-size: 16px; font-weight: 700; margin: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .repo-path { font-size: 12px; color: var(--muted); word-break: break-all; margin-top: 2px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0; }
  .tag {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 11.5px; font-weight: 600; padding: 2px 8px;
    border-radius: 999px; line-height: 1.5;
  }
  .tag.green { background: var(--green-bg); color: var(--green); }
  .tag.amber { background: var(--amber-bg); color: var(--amber); }
  .tag.red { background: var(--red-bg); color: var(--red); }
  .tag.blue { background: var(--blue-bg); color: var(--blue); }
  .tag.purple { background: var(--purple-bg); color: var(--purple); }
  .tag.gray { background: var(--gray-bg); color: var(--gray); }

  .meta-rows { font-size: 12.5px; color: var(--muted); display: grid; gap: 4px; margin-bottom: 12px; }
  .meta-rows strong { color: var(--text); font-weight: 600; }
  .repo-actions { display: flex; gap: 8px; flex-wrap: wrap; padding-top: 10px; border-top: 1px solid var(--border); }

  .switch { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
  .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
  .slider {
    width: 36px; height: 20px; border-radius: 999px; background: var(--border-strong);
    position: relative; transition: background 0.15s;
  }
  .slider::after {
    content: ""; position: absolute; top: 2px; left: 2px;
    width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 0.15s;
  }
  .switch input:checked + .slider { background: var(--primary); }
  .switch input:checked + .slider::after { transform: translateX(16px); }

  .split { display: grid; grid-template-columns: 240px 1fr; gap: 16px; align-items: start; }
  @media (max-width: 820px) { .split { grid-template-columns: 1fr; } }
  .side-list { display: flex; flex-direction: column; gap: 4px; }
  .side-item {
    text-align: left; justify-content: space-between; width: 100%;
    border: 1px solid transparent; background: transparent; padding: 9px 12px;
  }
  .side-item:hover { background: var(--surface-2); border-color: var(--border); }
  .side-item.active { background: var(--primary-soft); color: var(--primary); border-color: var(--primary); }

  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
  .field label { font-size: 12px; font-weight: 600; color: var(--muted); }
  .field input[type="text"], .field select, .field textarea {
    width: 100%; padding: 8px 10px; border-radius: 8px;
    border: 1px solid var(--border-strong); background: var(--surface-2); color: var(--text);
    font-size: 13px;
  }
  .field input:focus, .field select:focus, .field textarea:focus {
    outline: none; border-color: var(--primary);
  }
  .checkbox-row { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 6px 0; }
  textarea.code {
    width: 100%; min-height: 440px; padding: 14px; border-radius: 10px;
    border: 1px solid var(--border-strong); background: var(--code-bg); color: var(--code-fg);
    font-size: 12.5px; line-height: 1.55; resize: vertical; tab-size: 2;
  }
  pre.log {
    margin: 0; padding: 14px; border-radius: 10px;
    background: var(--code-bg); color: var(--code-fg);
    font-size: 12px; line-height: 1.55; overflow: auto; max-height: 540px;
    white-space: pre-wrap; word-break: break-word;
  }
  .row-item {
    display: grid; gap: 8px; align-items: start;
    padding: 10px; border: 1px solid var(--border); border-radius: 8px;
    background: var(--surface-2); margin-bottom: 8px;
  }
  .seg { display: inline-flex; border: 1px solid var(--border-strong); border-radius: 8px; overflow: hidden; }
  .seg button { border: none; border-radius: 0; padding: 5px 12px; font-size: 12.5px; }
  .seg button.active { background: var(--primary); color: #fff; }

  .section-title { font-size: 13.5px; font-weight: 700; margin: 16px 0 8px; display: flex; align-items: center; justify-content: space-between; }
  .hint { font-size: 12px; color: var(--muted); }
  .empty { text-align: center; padding: 40px 16px; color: var(--muted); }
  .doctor-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 8px; }
  .doctor-row { display: flex; align-items: center; gap: 8px; font-size: 12.5px; padding: 6px 10px; border-radius: 8px; background: var(--surface-2); }

  .toast {
    position: fixed; right: 20px; bottom: 20px; z-index: 99;
    padding: 11px 16px; border-radius: 10px; font-size: 13px; font-weight: 500;
    background: var(--text); color: var(--bg); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
    max-width: 460px; display: none;
  }
  .toast.error { background: #dc2626; color: #fff; }
  .toast.success { background: #16a34a; color: #fff; }
  .toast.show { display: block; }
  .banner {
    padding: 10px 14px; border-radius: 8px; font-size: 12.5px; margin-bottom: 12px;
    border: 1px solid var(--border); background: var(--surface-2);
  }
  .banner.warn { background: var(--amber-bg); color: var(--amber); border-color: rgba(180, 83, 9, 0.3); }
  .banner.err { background: var(--red-bg); color: var(--red); border-color: rgba(185, 28, 28, 0.3); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo">FS</div>
      <div>
        <h1>forksync 控制台</h1>
        <p id="subtitle">正在加载状态...</p>
      </div>
    </div>
    <div class="toolbar">
      <button id="btn-refresh" onclick="refreshAll()">刷新</button>
      <button onclick="toggleTheme()" id="btn-theme">深浅色</button>
      <button onclick="triggerCheck(null)">全部检查</button>
      <button class="primary" onclick="triggerRun(null)">立即同步全部</button>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="overview" onclick="switchTab('overview')">总览</button>
    <button class="tab" data-tab="sessions" onclick="switchTab('sessions')">交接会话 <span class="badge" id="badge-sessions">0</span></button>
    <button class="tab" data-tab="config" onclick="switchTab('config')">配置管理</button>
    <button class="tab" data-tab="logs" onclick="switchTab('logs')">运行日志</button>
  </nav>

  <section id="panel-overview" class="panel active"></section>
  <section id="panel-sessions" class="panel"></section>
  <section id="panel-config" class="panel"></section>
  <section id="panel-logs" class="panel"></section>
</div>

<div id="toast" class="toast"></div>

<script>
const TOKEN = document.querySelector('meta[name="forksync-token"]').content;
let state = {
  tab: "overview",
  overview: null,
  configTarget: "registry", // "registry" | repo index number
  configMode: "form",       // "form" | "yaml"
  configData: null,
  logTarget: "service",     // "service" | "repo:0:sync" | "repo:0:fail" | "job:<id>"
  activeJobPoll: null,
  selectedSessionId: null,
};

function initTheme() {
  const saved = localStorage.getItem("forksync-theme");
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme") || "light";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("forksync-theme", next);
}

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtTime(iso) {
  if (!iso) return "从未运行";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", { hour12: false });
}

function statusTag(status, enabled = true) {
  if (!enabled) return '<span class="tag gray">已禁用</span>';
  const s = String(status || "NEVER").toUpperCase();
  const map = {
    SYNCED_CLEAN: ["green", "无冲突已同步"],
    SYNCED_AI: ["green", "AI 已同步"],
    PR_OPENED: ["blue", "已建 PR"],
    NO_CHANGE: ["gray", "已是最新"],
    WAITING: ["blue", "等待 reconcile"],
    CONFLICT: ["amber", "待解冲突"],
    VERIFY_FAILED: ["amber", "验证失败"],
    NEEDS_AI_PUBLISH: ["purple", "待 AI 收尾"],
    FAILED: ["red", "同步失败"],
    ERROR: ["red", "异常"],
    NEVER: ["gray", "未运行"],
  };
  const [cls, label] = map[s] || ["gray", s];
  return '<span class="tag ' + cls + '">' + esc(label) + '</span>';
}

let toastTimer = null;
function showToast(msg, kind = "") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast show" + (kind ? " " + kind : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 4200);
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.method && opts.method !== "GET") {
    headers["x-forksync-token"] = TOKEN;
    headers["content-type"] = "application/json";
  }
  const targetUrl = typeof url === "string" && url.startsWith("/api/") ? "." + url : url;
  const res = await fetch(targetUrl, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("active", el.dataset.tab === tab));
  document.querySelectorAll(".panel").forEach((el) => el.classList.toggle("active", el.id === "panel-" + tab));
  if (tab === "overview") renderOverview();
  if (tab === "sessions") renderSessions();
  if (tab === "config") loadAndRenderConfig();
  if (tab === "logs") loadAndRenderLogs();
}

async function refreshAll() {
  try {
    state.overview = await api("/api/overview");
    document.getElementById("subtitle").textContent =
      "注册表：" + state.overview.registryPath + " · 刷新于 " + fmtTime(state.overview.now);
    const badge = document.getElementById("badge-sessions");
    const count = state.overview.sessions.length;
    badge.textContent = String(count);
    badge.className = "badge" + (count > 0 ? " warn" : "");

    if (state.tab === "overview") renderOverview();
    if (state.tab === "sessions") renderSessions();
    if (state.tab === "config" && !state.configData) loadAndRenderConfig();
    if (state.tab === "logs") loadAndRenderLogs();
  } catch (err) {
    showToast("加载状态失败：" + err.message, "error");
  }
}

function renderOverview() {
  const ov = state.overview;
  const el = document.getElementById("panel-overview");
  if (!ov) { el.innerHTML = '<div class="empty">加载中...</div>'; return; }

  const enabledCount = ov.repos.filter((r) => r.enabled).length;
  const runningJobs = ov.jobs.filter((j) => j.status === "running").length;
  const doctorOk = ov.doctor.ok;

  let html = "";
  if (ov.registryError) {
    html += '<div class="banner err">注册表解析失败：' + esc(ov.registryError) + '（请前往「配置管理 → YAML 源码」修正）</div>';
  }
  html += '<div class="stats">'
    + '<div class="card"><div class="stat-label">已注册仓库</div><div class="stat-value">' + ov.repos.length + '</div><div class="stat-sub">已启用 ' + enabledCount + ' 个</div></div>'
    + '<div class="card"><div class="stat-label">活跃交接会话</div><div class="stat-value" style="color:' + (ov.sessions.length ? 'var(--amber)' : 'var(--green)') + '">' + ov.sessions.length + '</div><div class="stat-sub">' + (ov.sessions.length ? '存在待处理冲突或失败' : '无残留 worktree') + '</div></div>'
    + '<div class="card"><div class="stat-label">环境体检 (doctor)</div><div class="stat-value" style="color:' + (doctorOk ? 'var(--green)' : 'var(--red)') + '">' + (doctorOk ? '正常' : '异常') + '</div><div class="stat-sub">' + ov.doctor.checks.filter((c) => c.ok).length + ' / ' + ov.doctor.checks.length + ' 项通过</div></div>'
    + '<div class="card"><div class="stat-label">控制台任务</div><div class="stat-value">' + runningJobs + '</div><div class="stat-sub">历史记录 ' + ov.jobs.length + ' 条</div></div>'
    + '</div>';

  if (ov.repos.length === 0) {
    html += '<div class="card empty">尚未注册任何 Fork 仓库。前往 <button class="sm primary" onclick="openConfig(\\'registry\\')">配置管理</button> 添加仓库路径。</div>';
  } else {
    html += '<div class="repo-grid">';
    for (const r of ov.repos) {
      const last = r.lastStatus;
      html += '<div class="card">'
        + '<div class="repo-head">'
        + '<div>'
        + '<h3 class="repo-title">' + esc(r.name) + ' ' + statusTag(last?.status, r.enabled)
        + (r.configDirty ? ' <span class="tag amber">配置未提交</span>' : '')
        + '</h3>'
        + '<div class="repo-path">' + esc(r.path) + '</div>'
        + '</div>'
        + '<label class="switch" title="启用/禁用该仓库巡检"><input type="checkbox" ' + (r.enabled ? 'checked' : '') + ' onchange="toggleRepo(' + r.index + ', this.checked)" /><span class="slider"></span></label>'
        + '</div>';

      html += '<div class="chips">';
      if (r.baseVersion) html += '<span class="tag blue">当前 ' + esc(r.baseVersion) + '</span>';
      if (r.strategy) html += '<span class="tag purple">策略: ' + esc(r.strategy) + (r.bumpPolicy ? ' (' + esc(r.bumpPolicy) + ')' : '') + '</span>';
      if (r.publishMode) html += '<span class="tag gray">发布: ' + esc(r.publishMode) + '</span>';
      if (r.requireAiBeforePublish) html += '<span class="tag gray">AI 收尾</span>';
      if (r.jj) html += '<span class="tag gray">jj colocated</span>';
      html += '</div>';

      if (r.configError) {
        html += '<div class="banner warn">配置提示：' + esc(r.configError) + '</div>';
      }

      html += '<div class="meta-rows">';
      html += '<div>最近运行：<strong>' + esc(fmtTime(last?.recordedAt)) + '</strong>' + (last?.targetVersion ? '（<code>' + esc(last.baseVersion || '') + ' → ' + esc(last.targetVersion) + '</code>）' : '') + '</div>';
      if (last?.tag) html += '<div>发布标签：<code>' + esc(last.tag) + '</code></div>';
      if (last?.note) html += '<div>处理说明：' + esc(last.note) + '</div>';
      if (last?.reason) html += '<div>原因：' + esc(last.reason) + '</div>';
      html += '</div>';

      html += '<div class="repo-actions">'
        + '<button class="sm" onclick="triggerCheck(' + r.index + ')">检查更新</button>'
        + '<button class="sm primary" onclick="triggerRun(' + r.index + ')" ' + (r.enabled ? '' : 'disabled') + '>立即同步</button>'
        + '<button class="sm" onclick="openConfig(' + r.index + ')">编辑配置</button>'
        + '<button class="sm" onclick="openRepoLog(' + r.index + ')">查看日志</button>'
        + '</div></div>';
    }
    html += '</div>';
  }

  if (ov.jobs.length > 0) {
    html += '<div class="card" style="margin-bottom:14px"><div class="section-title" style="margin-top:0">最近手动触发任务</div><div style="display:grid;gap:6px">';
    for (const j of ov.jobs.slice(0, 6)) {
      const cls = j.status === "running" ? "blue" : j.status === "done" ? "green" : "red";
      const lbl = j.status === "running" ? "运行中" : j.exitCode === 2 ? "待 AI 处理" : j.status === "done" ? "完成" : "失败";
      html += '<div class="doctor-row" style="justify-content:space-between">'
        + '<div><span class="tag ' + cls + '">' + lbl + '</span> <strong>' + esc(j.label) + '</strong> <span class="hint">' + esc(fmtTime(j.startedAt)) + '</span></div>'
        + '<button class="sm" onclick="openJobLog(\\'' + esc(j.id) + '\\')">查看输出</button>'
        + '</div>';
    }
    html += '</div></div>';
  }

  html += '<div class="card"><div class="section-title" style="margin-top:0">环境与配置体检 (doctor)</div><div class="doctor-grid">';
  for (const c of ov.doctor.checks) {
    const cls = c.ok ? "green" : c.optional ? "gray" : "red";
    const lbl = c.ok ? "OK" : c.optional ? "SKIP" : "FAIL";
    html += '<div class="doctor-row"><span class="tag ' + cls + '">' + lbl + '</span><strong>' + esc(c.name) + '</strong><span class="hint" style="overflow:hidden;text-overflow:ellipsis">' + esc(c.detail) + '</span></div>';
  }
  html += '</div></div>';

  el.innerHTML = html;
}

async function renderSessions() {
  const ov = state.overview;
  const el = document.getElementById("panel-sessions");
  if (!ov || ov.sessions.length === 0) {
    el.innerHTML = '<div class="card empty">当前没有活跃的交接会话，所有临时 worktree 均已清理干净。</div>';
    return;
  }

  let html = '<div style="display:grid;gap:14px">';
  for (const s of ov.sessions) {
    const cmd = "forksync publish " + s.sessionId + ' --note "resolved conflicts"';
    html += '<div class="card">'
      + '<div class="repo-head">'
      + '<div><h3 class="repo-title">' + esc(s.repoName) + ' ' + statusTag(s.status) + '</h3>'
      + '<div class="repo-path">Session: <code>' + esc(s.sessionId) + '</code> · 创建于 ' + esc(fmtTime(s.createdAt)) + '</div></div>'
      + '<div class="toolbar">'
      + '<button class="sm" onclick="copyText(\\'' + esc(cmd) + '\\')">复制发布命令</button>'
      + '<button class="sm" onclick="toggleHandoff(\\'' + esc(s.sessionId) + '\\')">查看 handoff.md</button>'
      + '<button class="sm danger" onclick="abortSession(\\'' + esc(s.sessionId) + '\\')">中止并清理</button>'
      + '</div></div>'
      + '<div class="meta-rows" style="margin-top:10px">'
      + '<div>版本：<code>' + esc(s.plan?.baseVersion) + ' → ' + esc(s.plan?.targetLabel || s.plan?.targetVersion) + '</code></div>'
      + '<div>Worktree：<code>' + esc(s.worktreeDir) + '</code></div>'
      + '</div>';
    if (s.conflictedFiles?.length) {
      html += '<div class="chips">' + s.conflictedFiles.map((f) => '<span class="tag amber">' + esc(f) + '</span>').join("") + '</div>';
    }
    html += '<div id="handoff-' + esc(s.sessionId) + '"></div></div>';
  }
  html += '</div>';
  el.innerHTML = html;
}

async function toggleHandoff(sessionId) {
  const box = document.getElementById("handoff-" + sessionId);
  if (!box) return;
  if (box.innerHTML) { box.innerHTML = ""; return; }
  try {
    const data = await api("/api/sessions/" + encodeURIComponent(sessionId));
    box.innerHTML = '<pre class="log" style="margin-top:10px;max-height:360px">' + esc(data.handoff || "(无 handoff.md)") + '</pre>';
  } catch (err) {
    showToast("读取 handoff 失败：" + err.message, "error");
  }
}

async function abortSession(sessionId) {
  const reason = prompt("请输入中止原因（将清理临时 worktree 并记录失败日志）：", "人工通过控制台中止");
  if (reason === null) return;
  try {
    await api("/api/actions/fail", { method: "POST", body: JSON.stringify({ sessionId, reason }) });
    showToast("会话已中止并清理", "success");
    await refreshAll();
  } catch (err) {
    showToast("中止失败：" + err.message, "error");
  }
}

function openConfig(target) {
  state.configTarget = target;
  state.configData = null;
  switchTab("config");
}

async function loadAndRenderConfig() {
  const ov = state.overview;
  const el = document.getElementById("panel-config");
  if (!ov) return;

  try {
    state.configData = state.configTarget === "registry"
      ? await api("/api/config/registry")
      : await api("/api/config/repo/" + state.configTarget);
  } catch (err) {
    el.innerHTML = '<div class="banner err">读取配置失败：' + esc(err.message) + '</div>';
    return;
  }

  let side = '<div class="card side-list">'
    + '<button class="side-item ' + (state.configTarget === "registry" ? "active" : "") + '" onclick="openConfig(\\'registry\\')"><span>宿主机 registry.yaml</span><span class="tag blue">全局</span></button>';
  for (const r of ov.repos) {
    side += '<button class="side-item ' + (state.configTarget === r.index ? "active" : "") + '" onclick="openConfig(' + r.index + ')"><span>' + esc(r.name) + '</span>' + (r.configDirty ? '<span class="tag amber">改</span>' : '') + '</button>';
  }
  side += '</div>';

  const cd = state.configData;
  const isReg = state.configTarget === "registry";
  const canForm = cd.parsed && typeof cd.parsed === "object";
  if (!canForm && state.configMode === "form") state.configMode = "yaml";

  let main = '<div class="card">'
    + '<div class="repo-head" style="margin-bottom:12px">'
    + '<div><h3 class="repo-title">' + (isReg ? "宿主机 registry.yaml" : esc(ov.repos[state.configTarget]?.name || "仓库") + " · .forksync.yaml")
    + (cd.gitDirty ? ' <span class="tag amber">本地已修改，待按需 git commit</span>' : '')
    + '</h3><div class="repo-path">' + esc(cd.path || cd.configPath) + '</div></div>'
    + '<div class="toolbar">'
    + '<div class="seg">'
    + '<button class="' + (state.configMode === "form" ? "active" : "") + '" ' + (canForm ? '' : 'disabled') + ' onclick="setConfigMode(\\'form\\')">表单编辑</button>'
    + '<button class="' + (state.configMode === "yaml" ? "active" : "") + '" onclick="setConfigMode(\\'yaml\\')">YAML 源码</button>'
    + '</div>'
    + '<button class="primary" onclick="saveCurrentConfig()">校验并保存</button>'
    + '</div></div>';

  if (cd.error) {
    main += '<div class="banner err">当前配置存在语法错误：' + esc(cd.error) + '</div>';
  }
  main += '<div id="cfg-error"></div>';

  if (state.configMode === "yaml") {
    main += '<div class="hint" style="margin-bottom:8px">支持直接编辑完整 YAML（完整保留注释与排版，按 Ctrl/Cmd+S 保存）。保存前会自动做 Schema 校验，并在 state 目录自动留存备份（不会污染 Git 仓库）。</div>'
      + '<textarea id="cfg-yaml" class="code" spellcheck="false">' + esc(cd.raw || "") + '</textarea>';
  } else if (isReg) {
    main += renderRegistryForm(cd.parsed || {});
  } else {
    main += renderRepoForm(cd.parsed || {});
  }

  main += '</div>';
  el.innerHTML = '<div class="split">' + side + main + '</div>';

  const ta = document.getElementById("cfg-yaml");
  if (ta) {
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveCurrentConfig();
      } else if (e.key === "Tab") {
        e.preventDefault();
        const start = ta.selectionStart;
        ta.value = ta.value.slice(0, start) + "  " + ta.value.slice(ta.selectionEnd);
        ta.selectionStart = ta.selectionEnd = start + 2;
      }
    });
  }
}

function setConfigMode(mode) {
  state.configMode = mode;
  loadAndRenderConfig();
}

function renderRegistryForm(p) {
  const escCmd = p.escalator?.command || "";
  const envEntries = Object.entries(p.env || {});
  const repos = Array.isArray(p.repos) ? p.repos : [];
  const notifiers = Array.isArray(p.notifiers) ? p.notifiers : [];

  let html = '<div class="hint" style="margin-bottom:12px">表单保存会按标准 YAML 重排并自动保留未在此展开的字段；如需保留原有注释请切换到「YAML 源码」。</div>'
    + '<div class="field"><label>AI 升级器命令（escalator.command，仅在冲突/验证失败/需 AI 收尾时触发）</label>'
    + '<input id="reg-esc-cmd" type="text" value="' + esc(escCmd) + '" placeholder="/path/to/escalator.sh" /></div>';

  html += '<div class="section-title"><span>注册仓库清单（repos）</span><button class="sm" onclick="addRegRepoRow()">+ 添加仓库</button></div>'
    + '<div id="reg-repos">';
  repos.forEach((item) => {
    const pathVal = typeof item === "string" ? item : (item.path || "");
    const enabled = typeof item === "string" ? true : (item.enabled !== false);
    html += regRepoRowHtml(pathVal, enabled);
  });
  html += '</div>';

  html += '<div class="section-title"><span>全局环境变量（env，例如代理或模型覆盖 FORKSYNC_PASEO_PROVIDER）</span><button class="sm" onclick="addEnvRow()">+ 添加变量</button></div>'
    + '<div id="reg-env">';
  envEntries.forEach(([k, v]) => { html += envRowHtml(k, v); });
  html += '</div>';

  html += '<div class="section-title"><span>通知器（notifiers）</span><button class="sm" onclick="addNotifierRow()">+ 添加通知器</button></div>'
    + '<div id="reg-notifiers">';
  notifiers.forEach((n) => { html += notifierRowHtml(n.type || "command", n.command || n.url || n.urlEnv || n.label || ""); });
  html += '</div>';

  return html;
}

function regRepoRowHtml(pathVal = "", enabled = true) {
  return '<div class="row-item" style="grid-template-columns:1fr auto auto">'
    + '<input type="text" class="rr-path" value="' + esc(pathVal) + '" placeholder="/absolute/path/to/fork-repo" />'
    + '<label class="checkbox-row"><input type="checkbox" class="rr-enabled" ' + (enabled ? 'checked' : '') + ' /> 启用</label>'
    + '<button class="sm danger" onclick="this.parentElement.remove()">删除</button></div>';
}
function addRegRepoRow() {
  document.getElementById("reg-repos").insertAdjacentHTML("beforeend", regRepoRowHtml());
}
function envRowHtml(k = "", v = "") {
  return '<div class="row-item" style="grid-template-columns:220px 1fr auto">'
    + '<input type="text" class="re-key" value="' + esc(k) + '" placeholder="KEY" />'
    + '<input type="text" class="re-val" value="' + esc(v) + '" placeholder="VALUE" />'
    + '<button class="sm danger" onclick="this.parentElement.remove()">删除</button></div>';
}
function addEnvRow() {
  document.getElementById("reg-env").insertAdjacentHTML("beforeend", envRowHtml());
}
function notifierRowHtml(type = "command", target = "") {
  return '<div class="row-item" style="grid-template-columns:150px 1fr auto">'
    + '<select class="rn-type">'
    + ["command", "webhook", "github-issue", "stdout"].map((t) => '<option value="' + t + '"' + (t === type ? ' selected' : '') + '>' + t + '</option>').join("")
    + '</select>'
    + '<input type="text" class="rn-target" value="' + esc(target) + '" placeholder="command 路径 / webhook URL / issue label" />'
    + '<button class="sm danger" onclick="this.parentElement.remove()">删除</button></div>';
}
function addNotifierRow() {
  document.getElementById("reg-notifiers").insertAdjacentHTML("beforeend", notifierRowHtml());
}

function renderRepoForm(p) {
  const up = p.upstream || {};
  const fk = p.fork || {};
  const pb = p.publish || {};
  const cmds = Array.isArray(p.verify?.commands) ? p.verify.commands : [];
  const rules = Array.isArray(p.ai?.rules) ? p.ai.rules : [];
  const reconcileOn = up.reconcile === true || (up.reconcile && up.reconcile.enabled !== false);

  let html = '<div class="hint" style="margin-bottom:12px">高级脚本钩子（<code>preCheckCommand</code>、<code>releaseCommand</code>、<code>readbackCommand</code>、<code>verify.setup</code>）会自动原样保留；如需编辑脚本或保留注释，请切换到「YAML 源码」。</div>'
    + '<div class="form-grid">'
    + '<div class="field"><label>仓库显示名 (name)</label><input id="rf-name" type="text" value="' + esc(p.name || "") + '" /></div>'
    + '<div class="field"><label>上游策略 (upstream.strategy)</label><select id="rf-strategy">'
    + ["semver-tag", "subtree", "branch", "custom"].map((s) => '<option value="' + s + '"' + ((up.strategy || "branch") === s ? ' selected' : '') + '>' + s + '</option>').join("")
    + '</select></div>'
    + '<div class="field"><label>版本触发粒度 (bumpPolicy，仅 semver-tag)</label><select id="rf-bump">'
    + ["patch", "minor", "major"].map((b) => '<option value="' + b + '"' + ((up.bumpPolicy || "minor") === b ? ' selected' : '') + '>' + b + '</option>').join("")
    + '</select></div>'
    + '<div class="field"><label>发布模式 (publish.mode)</label><select id="rf-pubmode">'
    + ["direct-push", "pull-request", "tag-release", "release-hook"].map((m) => '<option value="' + m + '"' + ((pb.mode || "direct-push") === m ? ' selected' : '') + '>' + m + '</option>').join("")
    + '</select></div>'
    + '</div>'
    + '<div class="form-grid">'
    + '<div class="field"><label>上游 URL (upstream.url)</label><input id="rf-upurl" type="text" value="' + esc(up.url || "") + '" /></div>'
    + '<div class="field"><label>上游分支 (upstream.branch)</label><input id="rf-upbranch" type="text" value="' + esc(up.branch || "main") + '" /></div>'
    + '<div class="field"><label>子目录前缀 (upstream.prefix，仅 subtree)</label><input id="rf-prefix" type="text" value="' + esc(up.prefix || "") + '" /></div>'
    + '<div class="field"><label>Fork 目标分支 (fork.branch)</label><input id="rf-fkbranch" type="text" value="' + esc(fk.branch || "main") + '" /></div>'
    + '<div class="field"><label>上游镜像分支 (mirrorUpstreamBranch，可选)</label><input id="rf-mirror" type="text" value="' + esc(fk.mirrorUpstreamBranch || "") + '" /></div>'
    + '<div class="field"><label>约定文档 (invariantsDoc)</label><input id="rf-doc" type="text" value="' + esc(fk.invariantsDoc || "FORK.md") + '" /></div>'
    + '</div>'
    + '<div style="display:flex;gap:20px;flex-wrap:wrap;margin-bottom:10px">'
    + '<label class="checkbox-row"><input id="rf-reconcile" type="checkbox" ' + (reconcileOn ? 'checked' : '') + ' /> 等待上游 reconcile 提交（semver-tag）</label>'
    + '<label class="checkbox-row"><input id="rf-reqai" type="checkbox" ' + (pb.requireAiBeforePublish ? 'checked' : '') + ' /> 无冲突合并后仍交 AI 收尾（如撰写中文更新公告）</label>'
    + '</div>';

  html += '<div class="section-title"><span>验证门禁命令（verify.commands）</span><button class="sm" onclick="addCmdRow()">+ 添加命令</button></div>'
    + '<div id="rf-cmds">';
  cmds.forEach((c) => {
    const nm = typeof c === "string" ? "" : (c.name || "");
    const run = typeof c === "string" ? c : (c.run || "");
    html += cmdRowHtml(nm, run);
  });
  html += '</div>';

  html += '<div class="field"><label>AI 解冲突规则（ai.rules，每行一条）</label>'
    + '<textarea id="rf-rules" rows="5">' + esc(rules.join("\\n")) + '</textarea></div>';

  return html;
}

function cmdRowHtml(name = "", run = "") {
  const rows = Math.min(6, Math.max(1, String(run).split("\\n").length));
  return '<div class="row-item" style="grid-template-columns:160px 1fr auto">'
    + '<input type="text" class="rc-name" value="' + esc(name) + '" placeholder="步骤名" />'
    + '<textarea class="rc-run" rows="' + rows + '" placeholder="shell 命令">' + esc(run) + '</textarea>'
    + '<button class="sm danger" onclick="this.parentElement.remove()">删除</button></div>';
}
function addCmdRow() {
  document.getElementById("rf-cmds").insertAdjacentHTML("beforeend", cmdRowHtml());
}

async function saveCurrentConfig() {
  const errBox = document.getElementById("cfg-error");
  if (errBox) errBox.innerHTML = "";
  const isReg = state.configTarget === "registry";
  const endpoint = isReg ? "/api/config/registry" : "/api/config/repo/" + state.configTarget;

  let body;
  if (state.configMode === "yaml") {
    body = { mode: "yaml", raw: document.getElementById("cfg-yaml").value };
  } else if (isReg) {
    const base = structuredClone(state.configData?.parsed || {});
    const escCmd = document.getElementById("reg-esc-cmd").value.trim();
    if (escCmd) base.escalator = { ...(base.escalator || {}), type: "command", command: escCmd };
    else delete base.escalator;

    const env = {};
    document.querySelectorAll("#reg-env .row-item").forEach((row) => {
      const k = row.querySelector(".re-key").value.trim();
      const v = row.querySelector(".re-val").value;
      if (k) env[k] = v;
    });
    base.env = env;

    const repos = [];
    const oldRepos = Array.isArray(state.configData?.parsed?.repos) ? state.configData.parsed.repos : [];
    document.querySelectorAll("#reg-repos .row-item").forEach((row, idx) => {
      const p = row.querySelector(".rr-path").value.trim();
      if (!p) return;
      const enabled = row.querySelector(".rr-enabled").checked;
      const prev = typeof oldRepos[idx] === "object" && oldRepos[idx]?.path === p ? oldRepos[idx] : {};
      repos.push({ ...prev, path: p, enabled });
    });
    base.repos = repos;

    const notifiers = [];
    document.querySelectorAll("#reg-notifiers .row-item").forEach((row) => {
      const type = row.querySelector(".rn-type").value;
      const target = row.querySelector(".rn-target").value.trim();
      if (type === "stdout") notifiers.push({ type });
      else if (type === "command" && target) notifiers.push({ type, command: target });
      else if (type === "webhook" && target) notifiers.push({ type, url: target });
      else if (type === "github-issue") notifiers.push({ type, ...(target ? { label: target } : {}) });
    });
    base.notifiers = notifiers;
    body = { mode: "structured", data: base };
  } else {
    const base = structuredClone(state.configData?.parsed || { version: 1 });
    base.version = base.version || 1;
    const nm = document.getElementById("rf-name").value.trim();
    if (nm) base.name = nm;
    base.upstream = { ...(base.upstream || {}) };
    base.upstream.strategy = document.getElementById("rf-strategy").value;
    const upUrl = document.getElementById("rf-upurl").value.trim();
    if (upUrl) base.upstream.url = upUrl;
    base.upstream.branch = document.getElementById("rf-upbranch").value.trim() || "main";
    if (base.upstream.strategy === "semver-tag") {
      base.upstream.bumpPolicy = document.getElementById("rf-bump").value;
      const recOn = document.getElementById("rf-reconcile").checked;
      base.upstream.reconcile = { ...(typeof base.upstream.reconcile === "object" && base.upstream.reconcile ? base.upstream.reconcile : {}), enabled: recOn };
      delete base.upstream.prefix;
    } else if (base.upstream.strategy === "subtree") {
      base.upstream.prefix = document.getElementById("rf-prefix").value.trim();
      delete base.upstream.bumpPolicy;
      delete base.upstream.reconcile;
    } else {
      delete base.upstream.prefix;
    }

    base.fork = { ...(base.fork || {}) };
    base.fork.branch = document.getElementById("rf-fkbranch").value.trim() || "main";
    const mirror = document.getElementById("rf-mirror").value.trim();
    if (mirror) base.fork.mirrorUpstreamBranch = mirror;
    else delete base.fork.mirrorUpstreamBranch;
    base.fork.invariantsDoc = document.getElementById("rf-doc").value.trim() || "FORK.md";

    base.publish = { ...(base.publish || {}) };
    base.publish.mode = document.getElementById("rf-pubmode").value;
    base.publish.requireAiBeforePublish = document.getElementById("rf-reqai").checked;

    const cmds = [];
    document.querySelectorAll("#rf-cmds .row-item").forEach((row, idx) => {
      const run = row.querySelector(".rc-run").value.replace(/\\s+$/, "");
      if (!run.trim()) return;
      const name = row.querySelector(".rc-name").value.trim() || ("check-" + (idx + 1));
      cmds.push({ name, run });
    });
    base.verify = { ...(base.verify || {}), commands: cmds };

    const rules = document.getElementById("rf-rules").value
      .split(/\\r?\\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    base.ai = { ...(base.ai || {}), rules };
    body = { mode: "structured", data: base };
  }

  try {
    const saved = await api(endpoint, { method: "PUT", body: JSON.stringify(body) });
    showToast("校验通过并已保存（原文件已自动备份）", "success");
    state.configData = { ...state.configData, raw: saved.raw, parsed: saved.parsed, error: null, gitDirty: saved.gitDirty };
    await refreshAll();
    loadAndRenderConfig();
  } catch (err) {
    if (errBox) errBox.innerHTML = '<div class="banner err">' + esc(err.message) + '</div>';
    showToast("保存失败：" + err.message, "error");
  }
}

async function toggleRepo(index, enabled) {
  try {
    await api("/api/repos/" + index + "/toggle", { method: "POST", body: JSON.stringify({ enabled }) });
    showToast(enabled ? "已启用仓库巡检" : "已禁用仓库巡检", "success");
    await refreshAll();
  } catch (err) {
    showToast("切换失败：" + err.message, "error");
    await refreshAll();
  }
}

async function triggerCheck(repoIndex) {
  try {
    const res = await api("/api/actions/check", { method: "POST", body: JSON.stringify({ repoIndex }) });
    showToast("已启动检查任务：" + res.job.label);
    openJobLog(res.job.id);
    await refreshAll();
  } catch (err) {
    showToast("启动检查失败：" + err.message, "error");
  }
}

async function triggerRun(repoIndex) {
  const targetLabel = repoIndex === null ? "全部已启用仓库" : (state.overview?.repos[repoIndex]?.name || "该仓库");
  if (!confirm("确定立即对「" + targetLabel + "」执行同步并按需升级 AI 处理吗？")) return;
  try {
    const res = await api("/api/actions/run", { method: "POST", body: JSON.stringify({ repoIndex, escalate: true }) });
    showToast("已启动同步任务：" + res.job.label);
    openJobLog(res.job.id);
    await refreshAll();
  } catch (err) {
    showToast("启动同步失败：" + err.message, "error");
  }
}

function openRepoLog(index) {
  state.logTarget = "repo:" + index + ":sync";
  switchTab("logs");
}
function openJobLog(jobId) {
  state.logTarget = "job:" + jobId;
  switchTab("logs");
}

async function loadAndRenderLogs() {
  clearTimeout(state.activeJobPoll);
  const ov = state.overview;
  const el = document.getElementById("panel-logs");
  if (!ov) return;

  let side = '<div class="card side-list">'
    + '<button class="side-item ' + (state.logTarget === "service" ? "active" : "") + '" onclick="selectLog(\\'service\\')"><span>service.log</span><span class="tag blue">全局</span></button>';
  for (const r of ov.repos) {
    side += '<button class="side-item ' + (state.logTarget === "repo:" + r.index + ":sync" ? "active" : "") + '" onclick="selectLog(\\'repo:' + r.index + ':sync\\')"><span>' + esc(r.name) + '</span><span class="tag gray">sync</span></button>';
    if (r.hasFailureLog) {
      side += '<button class="side-item ' + (state.logTarget === "repo:" + r.index + ":fail" ? "active" : "") + '" onclick="selectLog(\\'repo:' + r.index + ':fail\\')"><span>' + esc(r.name) + '</span><span class="tag red">fail</span></button>';
    }
  }
  for (const j of ov.jobs.slice(0, 8)) {
    const cls = j.status === "running" ? "blue" : j.status === "done" ? "green" : "red";
    side += '<button class="side-item ' + (state.logTarget === "job:" + j.id ? "active" : "") + '" onclick="selectLog(\\'job:' + esc(j.id) + '\\')"><span style="overflow:hidden;text-overflow:ellipsis">' + esc(j.label) + '</span><span class="tag ' + cls + '">' + (j.status === "running" ? "运行" : "任务") + '</span></button>';
  }
  side += '</div>';

  let title = "", pathHint = "", content = "", running = false;
  try {
    if (state.logTarget === "service") {
      const d = await api("/api/service-log");
      title = "定时服务日志（service.log）";
      pathHint = d.path;
      content = d.exists ? (d.content || "(空文件)") : "(尚未生成 service.log)";
    } else if (state.logTarget.startsWith("repo:")) {
      const [, idx, kind] = state.logTarget.split(":");
      const d = await api("/api/repos/" + idx + "/logs");
      title = d.name + (kind === "fail" ? " · 最近失败日志" : " · 同步日志");
      pathHint = kind === "fail" ? d.failureLogPath : d.syncLogPath;
      content = (kind === "fail" ? d.failureLog : d.syncLog) || "(暂无日志)";
    } else if (state.logTarget.startsWith("job:")) {
      const id = state.logTarget.slice(4);
      const j = await api("/api/jobs/" + encodeURIComponent(id));
      title = "任务输出 · " + j.label;
      pathHint = "状态: " + j.status + (j.exitCode !== null ? " (exit " + j.exitCode + ")" : "") + " · 开始于 " + fmtTime(j.startedAt);
      content = j.output || (j.status === "running" ? "(正在运行，等待输出...)" : "(无输出)");
      running = j.status === "running";
    }
  } catch (err) {
    content = "读取失败：" + err.message;
  }

  const main = '<div class="card">'
    + '<div class="repo-head" style="margin-bottom:10px">'
    + '<div><h3 class="repo-title">' + esc(title) + (running ? ' <span class="tag blue">运行中</span>' : '') + '</h3><div class="repo-path">' + esc(pathHint) + '</div></div>'
    + '<button class="sm" onclick="loadAndRenderLogs()">刷新日志</button>'
    + '</div>'
    + '<pre id="log-pre" class="log">' + esc(content) + '</pre>'
    + '</div>';
  el.innerHTML = '<div class="split">' + side + main + '</div>';
  const pre = document.getElementById("log-pre");
  if (pre) pre.scrollTop = pre.scrollHeight;

  if (running && state.tab === "logs") {
    state.activeJobPoll = setTimeout(loadAndRenderLogs, 1500);
  }
}

function selectLog(target) {
  state.logTarget = target;
  loadAndRenderLogs();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制到剪贴板", "success");
  } catch {
    prompt("请手动复制：", text);
  }
}

initTheme();
refreshAll();
</script>
</body>
</html>
`;
}
