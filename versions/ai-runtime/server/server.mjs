import { createUnifiedIdentity } from "./unified-identity.mjs";
import { createUnifiedGreenhouseReader } from "./unified-greenhouse.mjs";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { openRepository } from "./repository.mjs";
import { createGateway } from "./model-gateway.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createGreenhouseReader } from "./greenhouse-readonly.mjs";
import { createUpstreamProvider, upstreamStatus } from "./greenhouse-upstream.mjs";
import { createImageServer } from "./image-server.mjs";
import { createVoice } from "./voice.mjs";
import { loadEnv } from "./env.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))),
  env = loadEnv();
const port = Number(env.PORT || 8787);
function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}
async function readBody(req, limit = 12_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(Error("请求过大"), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(Error("JSON 格式无效"), { status: 400 });
  }
}
const legacyPath = env.DATA_PATH || path.join(root, "data/workbench.sqlite");
const legacyStore = fs.existsSync(legacyPath) ? new Store(legacyPath) : null;
const repo = await openRepository({
  filename: env.WORKSPACE_DATA_PATH || path.join(root, "data/workspace.sqlite"),
  databaseUrl: env.DATABASE_URL,
});
const gateway = createGateway(
  env,
  env.MODEL_CONFIG_PATH || path.join(root, "data/model-config.json"),
  {
    limits: {
      localConcurrency: Number(env.LOCAL_CONCURRENCY || 2),
      cloudConcurrency: Number(env.CLOUD_CONCURRENCY || 2),
    },
  },
);
const unifiedIdentity = createUnifiedIdentity({repo,env,legacyLinks: env.UNIFIED_LEGACY_LINKS_FILE ? JSON.parse(fs.readFileSync(env.UNIFIED_LEGACY_LINKS_FILE,"utf8")) : {}});
const imageServer = createImageServer({ repo, env, json, readBody, externalIdentity: unifiedIdentity });
// 温室只读上游装配。
// 只有 GREENHOUSE_UPSTREAM_BASE 与 GREENHOUSE_UPSTREAM_TOKEN 都配了才创建 provider；
// 缺任何一项就传 null，让 /greenhouses 明确返回 503（页面显示"尚未接通"），
// 而不是返回空数组假装"你没有棚"。
const greenhouseProvider = (() => {
  if (unifiedIdentity.enabled) {
    console.log('[greenhouse] 统一平台模式：使用当前账号权限读取温室数据');
    return null;
  }
  const st = upstreamStatus(env);
  if (!st.configured) {
    console.log(
      `[greenhouse] 未接入上游：缺 ${st.missing.join("、")}；/api/v2/greenhouses 将返回 503`,
    );
    return null;
  }
  console.log("[greenhouse] 上游只读接口已配置（只读，无设备控制能力）");
  return createUpstreamProvider(env);
})();
const greenhouseReader = unifiedIdentity.enabled ? createUnifiedGreenhouseReader({identity:unifiedIdentity,env}) : createGreenhouseReader({ repo, env, provider: greenhouseProvider });

const workspace = createWorkspace({
  repo,
  gateway,
  uploadDir: env.UPLOAD_PATH || path.join(root, "uploads"),
  json,
  readBody,
  legacyStore,
  secureCookies: env.COOKIE_SECURE === "true",
  createImageTask: imageServer.createTask,
  greenhouseReader,
  externalIdentity: unifiedIdentity,
  env,
  limits: {
    activeGen: Number(env.ACTIVE_GEN_CONCURRENCY || 2),
    activePerUser: Number(env.ACTIVE_PER_USER || 1),
    queuedPerUser: Number(env.QUEUED_PER_USER || 1),
    localConcurrency: Number(env.LOCAL_CONCURRENCY || 2),
    cloudConcurrency: Number(env.CLOUD_CONCURRENCY || 2),
  },
});
await workspace.start();
const voice = createVoice({ env, json, readBody, gateway, workspace });
const allowedOrigins = new Set(
  (
    env.ALLOWED_ORIGINS ||
    "http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:8787,http://localhost:8787"
  )
    .split(",")
    .map((s) => s.trim()),
);
const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.origin && !allowedOrigins.has(req.headers.origin))
      return json(res, 403, { error: "页面来源未授权" });
    const url = new URL(req.url, "http://127.0.0.1");
    if (
      req.method === "POST" &&
      !url.pathname.startsWith("/api/v2/voice/asr") &&
      !url.pathname.startsWith("/api/v2/voice/image") &&
      !String(req.headers["content-type"] || "").startsWith("application/json")
    )
      return json(res, 415, { error: "需要 application/json" });
    if (req.method === "GET" && url.pathname === "/api/v1/health")
      return json(res, 200, { ok: true, version: "0.4.0", storage: repo.type });
    if (unifiedIdentity.enabled && url.pathname.startsWith("/api/v2/")) await unifiedIdentity.authorize(req,url);
    if (await voice.handle(req, res, url)) return;
    if (await imageServer.handle(req, res, url)) return;
    if (await workspace.handle(req, res, url)) return;
    if (url.pathname.startsWith("/api/v1/"))
      return json(res, 410, {
        error:
          "旧版接口已停用，请使用新版工作台；旧记录由管理员在模型与规则页查看",
      });
    json(res, 404, { error: "接口不存在" });
  } catch (e) {
    if (!res.headersSent)
      json(res, e.status || 500, {
        error: e.status ? e.message : "服务处理失败，请重试或联系管理员",
      });
    else res.end();
  }
});
server.requestTimeout = 60000;
server.listen(port, "127.0.0.1", () =>
  console.log(`农业工作台 v0.4: http://127.0.0.1:${port} · ${repo.type}`),
);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.close();
  await workspace.stop();
  await repo.close();
  legacyStore?.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
