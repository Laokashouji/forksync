import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultRegistryPath,
  defaultStateRoot,
  expandHome,
  findRepoConfigPath,
  loadRegistry,
  loadRepoConfig,
  readConfigFile,
} from "./config.mjs";
import { failSession, runDoctor } from "./engine.mjs";
import { hasColocatedJj, refExists, runGit } from "./git.mjs";
import { readVersionAtRef } from "./resolve.mjs";
import {
  getRepoStateDir,
  listActiveSessions,
  loadSessionMeta,
  readLastStatus,
  sanitizeSlug,
} from "./session.mjs";
import { renderUiHtml } from "./ui-html.mjs";
import { parseYaml, stringifyYaml } from "./yaml.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_JOBS = 20;

function readTail(filePath, maxLines = 250) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 1 MiB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function backupOutsideRepo(targetPath, label) {
  if (!fs.existsSync(targetPath)) return;
  const backupDir = path.join(defaultStateRoot(), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const ext = path.extname(targetPath) || ".yaml";
  const dest = path.join(backupDir, `${sanitizeSlug(label)}${ext}.bak`);
  fs.copyFileSync(targetPath, dest);
}

function writeFileAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.forksync-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

function validateRegistryYaml(rawText) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "forksync-reg-val-"));
  const tmpFile = path.join(tmpDir, "registry.yaml");
  try {
    fs.writeFileSync(tmpFile, rawText, "utf8");
    const validated = loadRegistry(tmpFile);
    const parsed = parseYaml(rawText);
    return { validated, parsed };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function validateRepoYaml(repoDir, rawText, configExt = ".yaml") {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "forksync-repo-val-"));
  const tmpFile = path.join(tmpDir, `config${configExt}`);
  try {
    fs.writeFileSync(tmpFile, rawText, "utf8");
    const validated = loadRepoConfig(repoDir, { configPath: tmpFile });
    const parsed = configExt === ".json" ? JSON.parse(rawText) : parseYaml(rawText);
    return { validated, parsed };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isFileDirtyInGit(repoDir, filePath) {
  if (!filePath) return false;
  const rel = path.relative(repoDir, filePath);
  if (!rel || rel.startsWith("..")) return false;
  const res = runGit(repoDir, ["status", "--porcelain", "--", rel], { allowFailure: true });
  return res.status === 0 && res.stdout.trim().length > 0;
}

function readCurrentVersion(repoDir, cfg) {
  const versionFile = cfg?.upstream?.versionFile || "package.json";
  if (cfg?.fork?.branch) {
    const candidates = [
      `${cfg.fork.originRemote || "origin"}/${cfg.fork.branch}`,
      cfg.fork.branch,
    ];
    for (const ref of candidates) {
      if (refExists(repoDir, ref)) {
        const v = readVersionAtRef(repoDir, ref, versionFile);
        if (v) return v;
      }
    }
  }
  const full = path.join(repoDir, versionFile);
  if (!fs.existsSync(full)) return null;
  try {
    const raw = fs.readFileSync(full, "utf8");
    if (versionFile.endsWith(".json")) {
      return JSON.parse(raw)?.version ?? null;
    }
    return raw.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const u = new URL(origin);
    return u.host === host;
  } catch {
    return false;
  }
}

function readRegistrySafe(registryPath) {
  if (!fs.existsSync(registryPath)) {
    return {
      exists: false,
      path: registryPath,
      raw: "# forksync host registry\nenv: {}\nnotifiers: []\nrepos: []\n",
      parsed: { env: {}, notifiers: [], repos: [] },
      loaded: { path: registryPath, env: {}, escalator: null, notifiers: [], repos: [] },
      error: null,
    };
  }
  const raw = fs.readFileSync(registryPath, "utf8");
  try {
    const loaded = loadRegistry(registryPath);
    const parsed = readConfigFile(registryPath);
    return { exists: true, path: registryPath, raw, parsed, loaded, error: null };
  } catch (err) {
    return { exists: true, path: registryPath, raw, parsed: null, loaded: null, error: err.message };
  }
}

function resolveCliBin() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "forksync.mjs");
}

export function createUiServer(options = {}) {
  const registryPath = options.registryPath
    ? path.resolve(expandHome(options.registryPath))
    : defaultRegistryPath();
  const serviceLogPath = options.serviceLogPath
    ? path.resolve(expandHome(options.serviceLogPath))
    : path.join(defaultStateRoot(), "service.log");
  const csrfToken = options.csrfToken || crypto.randomBytes(18).toString("hex");
  const cliBin = resolveCliBin();

  const jobs = [];
  function pushJob(job) {
    jobs.unshift(job);
    if (jobs.length > MAX_JOBS) jobs.length = MAX_JOBS;
  }

  function spawnCliJob(label, args) {
    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const job = {
      id,
      label,
      args,
      status: "running",
      exitCode: null,
      output: "",
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    pushJob(job);

    const child = spawn(process.execPath, [cliBin, ...args], {
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const appendOut = (chunk) => {
      job.output += chunk.toString("utf8");
      if (job.output.length > 128 * 1024) {
        job.output = `...[truncated]\n${job.output.slice(-128 * 1024)}`;
      }
    };
    child.stdout.on("data", appendOut);
    child.stderr.on("data", appendOut);
    child.on("close", (code) => {
      job.exitCode = code ?? 1;
      job.status = code === 0 || code === 2 ? "done" : "error";
      job.finishedAt = new Date().toISOString();
    });
    child.on("error", (err) => {
      job.output += `\nError: ${err.message}\n`;
      job.exitCode = 1;
      job.status = "error";
      job.finishedAt = new Date().toISOString();
    });
    return job;
  }

  function buildOverview() {
    const reg = readRegistrySafe(registryPath);
    const doctor = runDoctor({ registryPath });
    const sessions = listActiveSessions();
    const entries = reg.loaded?.repos || [];

    const repos = entries.map((entry, index) => {
      const repoDir = path.resolve(entry.path);
      const exists = fs.existsSync(repoDir);
      let configPath = null;
      let cfg = null;
      let configError = null;
      if (exists) {
        try {
          configPath = findRepoConfigPath(repoDir, entry.configPath || null);
          if (configPath) {
            cfg = loadRepoConfig(repoDir, { configPath });
          } else {
            configError = "No .forksync.yaml found";
          }
        } catch (err) {
          configError = err.message;
        }
      } else {
        configError = "Directory does not exist";
      }

      const name = cfg?.name || entry.name || path.basename(repoDir);
      const lastStatus = readLastStatus(name);
      const baseVersion = exists ? readCurrentVersion(repoDir, cfg) : null;
      const syncLogFile = path.join(getRepoStateDir(name), "sync.log");
      const hasFailureLog = fs.existsSync(path.join(getRepoStateDir(name), "last-failure.log"));

      return {
        index,
        name,
        path: repoDir,
        exists,
        enabled: entry.enabled !== false,
        configPath,
        configError,
        configDirty: exists && configPath ? isFileDirtyInGit(repoDir, configPath) : false,
        strategy: cfg?.upstream?.strategy || null,
        bumpPolicy: cfg?.upstream?.strategy === "semver-tag" ? cfg.upstream.bumpPolicy : null,
        reconcileEnabled: Boolean(cfg?.upstream?.reconcile?.enabled),
        upstreamBranch: cfg?.upstream?.branch || null,
        upstreamPrefix: cfg?.upstream?.prefix || null,
        forkBranch: cfg?.fork?.branch || null,
        githubRepo: cfg?.fork?.githubRepo || null,
        publishMode: cfg?.publish?.mode || null,
        requireAiBeforePublish: Boolean(cfg?.publish?.requireAiBeforePublish),
        verifyCount: cfg?.verify?.commands?.length || 0,
        baseVersion,
        jj: exists ? hasColocatedJj(repoDir) : false,
        lastStatus,
        hasSyncLog: fs.existsSync(syncLogFile),
        hasFailureLog,
      };
    });

    return {
      now: new Date().toISOString(),
      stateRoot: defaultStateRoot(),
      registryPath,
      registryExists: reg.exists,
      registryError: reg.error,
      serviceLogPath,
      serviceLogExists: fs.existsSync(serviceLogPath),
      doctor,
      sessions,
      repos,
      jobs: jobs.map(({ id, label, status, exitCode, startedAt, finishedAt }) => ({
        id,
        label,
        status,
        exitCode,
        startedAt,
        finishedAt,
      })),
    };
  }

  function getRepoEntry(indexStr) {
    const index = Number.parseInt(indexStr, 10);
    const reg = readRegistrySafe(registryPath);
    if (!reg.loaded || !Number.isInteger(index) || index < 0 || index >= reg.loaded.repos.length) {
      return null;
    }
    return { index, entry: reg.loaded.repos[index], reg };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const method = (req.method || "GET").toUpperCase();
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/") {
        const html = renderUiHtml({ csrfToken });
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        if (!isAllowedOrigin(req)) {
          sendJson(res, 403, { error: "Forbidden origin" });
          return;
        }
        if (req.headers["x-forksync-token"] !== csrfToken) {
          sendJson(res, 403, { error: "Invalid or missing X-Forksync-Token" });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/overview") {
        sendJson(res, 200, buildOverview());
        return;
      }

      if (method === "GET" && pathname === "/api/service-log") {
        const exists = fs.existsSync(serviceLogPath);
        sendJson(res, 200, {
          path: serviceLogPath,
          exists,
          content: exists ? readTail(serviceLogPath, 300) : "",
        });
        return;
      }

      const repoLogMatch = pathname.match(/^\/api\/repos\/(\d+)\/logs$/);
      if (method === "GET" && repoLogMatch) {
        const hit = getRepoEntry(repoLogMatch[1]);
        if (!hit) return sendJson(res, 404, { error: "Repository not found in registry" });
        const repoDir = path.resolve(hit.entry.path);
        let name = hit.entry.name || path.basename(repoDir);
        try {
          const cfg = loadRepoConfig(repoDir, { configPath: hit.entry.configPath || null });
          name = cfg.name;
        } catch {}
        const dir = getRepoStateDir(name);
        sendJson(res, 200, {
          name,
          syncLogPath: path.join(dir, "sync.log"),
          syncLog: readTail(path.join(dir, "sync.log"), 250) || "",
          failureLogPath: path.join(dir, "last-failure.log"),
          failureLog: readTail(path.join(dir, "last-failure.log"), 200) || "",
        });
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === "GET" && sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        try {
          const meta = loadSessionMeta(sessionId);
          const handoff = meta.handoffPath && fs.existsSync(meta.handoffPath)
            ? fs.readFileSync(meta.handoffPath, "utf8")
            : "";
          sendJson(res, 200, { meta, handoff });
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }

      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (method === "GET" && jobMatch) {
        const job = jobs.find((j) => j.id === jobMatch[1]);
        if (!job) return sendJson(res, 404, { error: "Job not found" });
        sendJson(res, 200, job);
        return;
      }

      if (pathname === "/api/config/registry") {
        if (method === "GET") {
          const reg = readRegistrySafe(registryPath);
          sendJson(res, 200, {
            path: reg.path,
            exists: reg.exists,
            raw: reg.raw,
            parsed: reg.parsed,
            error: reg.error,
          });
          return;
        }
        if (method === "PUT") {
          const body = await readJsonBody(req);
          let rawToWrite = "";
          if (body.mode === "structured") {
            if (!body.data || typeof body.data !== "object") {
              return sendJson(res, 400, { error: "Missing structured data object" });
            }
            rawToWrite = `# forksync host registry\n${stringifyYaml(body.data)}\n`;
          } else if (typeof body.raw === "string") {
            rawToWrite = body.raw.endsWith("\n") ? body.raw : `${body.raw}\n`;
          } else {
            return sendJson(res, 400, { error: "Provide raw YAML string or mode=structured with data" });
          }

          let validated;
          try {
            validated = validateRegistryYaml(rawToWrite);
          } catch (err) {
            return sendJson(res, 400, { error: `Validation failed: ${err.message}` });
          }

          backupOutsideRepo(registryPath, "registry");
          writeFileAtomic(registryPath, rawToWrite);
          sendJson(res, 200, {
            ok: true,
            path: registryPath,
            raw: rawToWrite,
            parsed: validated.parsed,
          });
          return;
        }
      }

      const repoCfgMatch = pathname.match(/^\/api\/config\/repo\/(\d+)$/);
      if (repoCfgMatch) {
        const hit = getRepoEntry(repoCfgMatch[1]);
        if (!hit) return sendJson(res, 404, { error: "Repository not found in registry" });
        const repoDir = path.resolve(hit.entry.path);
        const configPath = findRepoConfigPath(repoDir, hit.entry.configPath || null)
          || path.join(repoDir, ".forksync.yaml");
        const ext = path.extname(configPath) || ".yaml";

        if (method === "GET") {
          const exists = fs.existsSync(configPath);
          const raw = exists ? fs.readFileSync(configPath, "utf8") : "";
          let parsed = null;
          let error = null;
          if (exists) {
            try {
              parsed = readConfigFile(configPath);
            } catch (err) {
              error = err.message;
            }
          }
          sendJson(res, 200, {
            index: hit.index,
            repoDir,
            configPath,
            exists,
            raw,
            parsed,
            error,
            gitDirty: exists ? isFileDirtyInGit(repoDir, configPath) : false,
          });
          return;
        }

        if (method === "PUT") {
          if (!fs.existsSync(repoDir)) {
            return sendJson(res, 400, { error: `Repository directory does not exist: ${repoDir}` });
          }
          const body = await readJsonBody(req);
          let rawToWrite = "";
          if (body.mode === "structured") {
            if (!body.data || typeof body.data !== "object") {
              return sendJson(res, 400, { error: "Missing structured data object" });
            }
            rawToWrite = ext === ".json"
              ? `${JSON.stringify(body.data, null, 2)}\n`
              : `# forksync configuration\n${stringifyYaml(body.data)}\n`;
          } else if (typeof body.raw === "string") {
            rawToWrite = body.raw.endsWith("\n") ? body.raw : `${body.raw}\n`;
          } else {
            return sendJson(res, 400, { error: "Provide raw YAML string or mode=structured with data" });
          }

          let validated;
          try {
            validated = validateRepoYaml(repoDir, rawToWrite, ext);
          } catch (err) {
            return sendJson(res, 400, { error: `Validation failed: ${err.message}` });
          }

          backupOutsideRepo(configPath, `repo-${path.basename(repoDir)}`);
          writeFileAtomic(configPath, rawToWrite);
          sendJson(res, 200, {
            ok: true,
            configPath,
            raw: rawToWrite,
            parsed: validated.parsed,
            gitDirty: isFileDirtyInGit(repoDir, configPath),
          });
          return;
        }
      }

      const toggleMatch = pathname.match(/^\/api\/repos\/(\d+)\/toggle$/);
      if (method === "POST" && toggleMatch) {
        const hit = getRepoEntry(toggleMatch[1]);
        if (!hit) return sendJson(res, 404, { error: "Repository not found in registry" });
        const body = await readJsonBody(req);
        const parsed = structuredClone(hit.reg.parsed || {});
        if (!Array.isArray(parsed.repos) || !parsed.repos[hit.index]) {
          return sendJson(res, 400, { error: "Registry repos list is out of sync" });
        }
        const cur = parsed.repos[hit.index];
        const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : !(cur?.enabled !== false);
        parsed.repos[hit.index] = typeof cur === "string"
          ? { path: cur, enabled: nextEnabled }
          : { ...cur, enabled: nextEnabled };
        const rawToWrite = `# forksync host registry\n${stringifyYaml(parsed)}\n`;
        validateRegistryYaml(rawToWrite);
        backupOutsideRepo(registryPath, "registry");
        writeFileAtomic(registryPath, rawToWrite);
        sendJson(res, 200, { ok: true, enabled: nextEnabled });
        return;
      }

      if (method === "POST" && pathname === "/api/actions/check") {
        const body = await readJsonBody(req);
        if (body.repoIndex !== undefined && body.repoIndex !== null) {
          const hit = getRepoEntry(String(body.repoIndex));
          if (!hit) return sendJson(res, 404, { error: "Repository not found" });
          const args = ["check", "--repo", hit.entry.path, "--registry", registryPath];
          if (hit.entry.configPath) args.push("--config", hit.entry.configPath);
          const job = spawnCliJob(`check ${path.basename(hit.entry.path)}`, args);
          return sendJson(res, 202, { job });
        }
        const job = spawnCliJob("check all (dry-run)", [
          "run-all",
          "--dry-run",
          "--registry",
          registryPath,
        ]);
        sendJson(res, 202, { job });
        return;
      }

      if (method === "POST" && pathname === "/api/actions/run") {
        const body = await readJsonBody(req);
        const escalate = body.escalate !== false;
        const dryRun = Boolean(body.dryRun);
        if (body.repoIndex !== undefined && body.repoIndex !== null) {
          const hit = getRepoEntry(String(body.repoIndex));
          if (!hit) return sendJson(res, 404, { error: "Repository not found" });
          const args = ["run", "--repo", hit.entry.path, "--registry", registryPath];
          if (hit.entry.configPath) args.push("--config", hit.entry.configPath);
          if (escalate) args.push("--escalate");
          if (dryRun) args.push("--dry-run");
          if (body.target) args.push("--target", String(body.target));
          const job = spawnCliJob(
            `${dryRun ? "dry-run" : "run"} ${path.basename(hit.entry.path)}`,
            args,
          );
          return sendJson(res, 202, { job });
        }
        const args = ["run-all", "--registry", registryPath];
        if (escalate) args.push("--escalate");
        if (dryRun) args.push("--dry-run");
        const job = spawnCliJob(dryRun ? "dry-run all" : "run-all", args);
        sendJson(res, 202, { job });
        return;
      }

      if (method === "POST" && pathname === "/api/actions/fail") {
        const body = await readJsonBody(req);
        if (!body.sessionId) return sendJson(res, 400, { error: "Missing sessionId" });
        const result = await failSession(String(body.sessionId), {
          registryPath,
          reason: String(body.reason || "Aborted from forksync UI"),
          noNotify: Boolean(body.noNotify),
        });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return { server, csrfToken, registryPath, serviceLogPath };
}

export async function startUiServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port !== undefined && options.port !== null ? Number(options.port) : 4789;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  const instance = createUiServer(options);
  await new Promise((resolve, reject) => {
    instance.server.once("error", reject);
    instance.server.listen(port, host, () => resolve());
  });
  const addr = instance.server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;
  return { ...instance, host, port: actualPort, url };
}
