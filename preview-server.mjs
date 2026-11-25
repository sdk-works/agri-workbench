/**
 * 融合测试版服务（演示数据）。
 *
 * 与 serve-demo.mjs 的区别——那个是本地验证脚本，这个是可部署的测试实例：
 *   1. 端口、数据目录、静态目录全部由环境变量控制，不写死；
 *   2. **不内置默认口令**。启动时必须由外部注入 ADMIN_PASSWORD，
 *      否则拒绝启动。避免"演示账号暴露到公网"这类事故；
 *   3. 每个响应都带 X-Preview-Env 头，前端也会显示"测试环境"标识；
 *   4. 演示上游在名字里就带"（演示）"，不靠调用方记得标注。
 *
 * 仍然只读：没有设备控制、没有写温室数据的接口。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { openRepository } from "./server/repository.mjs";
import { createWorkspace, domains } from "./server/workspace.mjs";
import { createGreenhouseReader } from "./server/greenhouse-readonly.mjs";
import { createUpstreamProvider } from "./server/greenhouse-upstream.mjs";

// ───────── 配置（全部来自环境变量） ─────────

const PORT = Number(process.env.PREVIEW_PORT || 0);
const BIND = process.env.PREVIEW_BIND || "127.0.0.1";
const DATA_DIR = process.env.PREVIEW_DATA_DIR || "";
const DIST_DIR = process.env.PREVIEW_DIST_DIR || "";
const ADMIN_USER = process.env.PREVIEW_ADMIN_USER || "demo";
const ADMIN_PASSWORD = process.env.PREVIEW_ADMIN_PASSWORD || "";
const PHOTO_SECRET = process.env.PREVIEW_PHOTO_SECRET || "";
const ENV_LABEL = process.env.PREVIEW_LABEL || "融合测试版 · 演示数据";

function die(msg) {
  console.error(`[preview] 启动失败：${msg}`);
  process.exit(1);
}

if (!PORT) die("缺少 PREVIEW_PORT");
if (!DATA_DIR) die("缺少 PREVIEW_DATA_DIR");
if (!DIST_DIR) die("缺少 PREVIEW_DIST_DIR");
if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
  die(`静态目录里没有 index.html：${DIST_DIR}`);
}
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  // 不允许默认弱口令。测试版也可能通过隧道被看到，口令不能猜。
  die("缺少 PREVIEW_ADMIN_PASSWORD（至少 12 位）。测试版不使用内置默认口令。");
}
if (!PHOTO_SECRET) die("缺少 PREVIEW_PHOTO_SECRET");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, "uploads"), { recursive: true });

const repo = await openRepository({ filename: path.join(DATA_DIR, "preview.sqlite") });

const json = (res, s, d) => {
  res.writeHead(s, {
    "Content-Type": "application/json",
    // 每个响应都标明这是测试环境，避免被误当成生产
    "X-Preview-Env": "demo-data",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(d));
};

const readBody = async (req) => {
  const c = [];
  for await (const x of req) c.push(x);
  const r = Buffer.concat(c).toString();
  return r ? JSON.parse(r) : {};
};

// ───────── 演示模型 ─────────
//
// 不连任何真实模型。把 system_prompt 里的温室读数回显出来，
// 这样"数据确实进了模型"在页面上肉眼可见，而不是只能看日志。
const gateway = {
  publicConfig: () => ({ local: { model: "demo-model" }, cloud: { model: "demo-model" } }),
  fallbackEnabled: () => false,
  roleEnabled: (r) => r === "local",
  roleSupportsImage: () => false,
  modelFor: () => "demo-model",
  judge: async () => ({ status: "skipped" }),
  call: async (role, messages) => {
    const all = (Array.isArray(messages) ? messages : [])
      .map((m) => String(m?.content || ""))
      .join("\n");
    const reading = all.match(/当前读数：[^\n]+/)?.[0] || "";
    // 取**最后一个**【】：prompt 里第一个【】是段落标题「用户本次关联了温室实时数据」，
    // 棚名在后面。用第一个会把标题当棚名，页面看起来像出了故障。
    const names = [...all.matchAll(/【([^】]+)】/g)].map((m) => m[1]);
    const name = names.length ? names[names.length - 1] : "";
    const reread = all.includes("提交时重新读取");
    const seen = reading ? `${name}｜${reading}` : "";
    if (!seen) {
      return {
        answer:
          "（演示模型）这一轮没有收到温室数据。如果你刚才点了「关联温室数据」，请确认已点「确认关联」。",
        model: "demo-model",
        provider: "local",
      };
    }
    return {
      answer:
        `（演示模型收到温室数据）我看到的现场数据是：${seen}\n\n` +
        (reread
          ? "注意：你在预览时看到的是另一份数据，以上是提交时重新读取的最新读数。"
          : "这是你确认的那一份数据。") +
        "\n\n以上为演示数据，不代表真实设备状态。",
      model: "demo-model",
      provider: "local",
    };
  },
};

// ───────── 演示上游（替身） ─────────
//
// 所有棚名都带"（演示）"。不靠调用方记得标注——数据源头就标好。
const demoFetch = async (url) => {
  const u = new URL(url);
  const p = u.pathname;
  const J = (v) =>
    new Response(JSON.stringify(v), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  if (p === "/v1/ai/whoami") {
    return J({
      subject: "demo-viewer",
      display_name: "演示账号",
      role: "viewer",
      greenhouse_ids: ["GH-1", "GH-2"],
      // 显式返回：契约要求必填，演示替身也必须遵守，不能依赖默认值
      scope_complete: true,
    });
  }

  if (p === "/v1/ai/greenhouses") {
    return J({
      items: [
        { id: "GH-1", name: "1号棚（演示）", crop_type: "番茄" },
        { id: "GH-2", name: "2号棚（演示）", crop_type: "黄瓜" },
      ],
    });
  }

  if (p.endsWith("/summary")) {
    const id = p.split("/")[3];
    const name = id === "GH-1" ? "1号棚（演示）" : "2号棚（演示）";
    // 每次调用都给新的采样时间：这样"预览后数据变化"的提示可以被真实触发，
    // 而不是靠伪造指纹来演示。
    const now = Date.now();
    return J({
      greenhouse_id: id,
      greenhouse_name: name,
      readings: [
        { metric: "air_temperature", value: id === "GH-1" ? 24.5 : 19.2, unit: "°C" },
        { metric: "air_humidity", value: 65, unit: "%" },
        { metric: "soil_moisture", value: 38, unit: "%" },
        { metric: "light_intensity", value: 12000, unit: "lux" },
      ],
      received_at: new Date(now).toISOString(),
      sampled_at: new Date(now - 120000).toISOString(),
      time_quality: 1,
    });
  }

  if (p.endsWith("/series")) {
    // 10 分钟一个点，中间留 2 小时断档——既画出连续线，又能验证"断档必须断开"
    const now = Date.now();
    const pts = [];
    for (let i = 0; i < 144; i++) {
      if (i >= 60 && i <= 72) continue;
      pts.push({
        t: new Date(now - (144 - i) * 600000).toISOString(),
        values: { air_temperature: 20 + Math.sin(i / 12) * 4 },
      });
    }
    return J({ greenhouse_id: "GH-1", metrics: ["air_temperature"], points: pts });
  }

  if (p.endsWith("/alarms")) {
    return J({ items: [], counts: { active: 0, cleared: 0 } });
  }

  if (p.endsWith("/photos")) {
    return J({
      items: [],
      local_offline: true,
      hint: "演示环境：本地照片服务器未接入，这是预期的离线状态，不是故障",
    });
  }

  return J({});
};

// 上游凭据用明显的演示值：万一漏到某处，一眼能看出不是真的
const env = {
  GREENHOUSE_UPSTREAM_BASE: "https://demo.invalid",
  GREENHOUSE_UPSTREAM_TOKEN: "DEMO-TOKEN-NOT-REAL",
  GREENHOUSE_PHOTO_SECRET: PHOTO_SECRET,
};

const provider = createUpstreamProvider(env, { fetchImpl: demoFetch });
const reader = createGreenhouseReader({ repo, env, provider });
const ws = createWorkspace({
  repo,
  gateway,
  uploadDir: path.join(DATA_DIR, "uploads"),
  json,
  readBody,
  env,
  greenhouseReader: reader,
});

// ───────── 静态文件 ─────────

const MIME = {
  ".html": "text/html;charset=utf-8",
  ".js": "text/javascript;charset=utf-8",
  ".css": "text/css;charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

/**
 * 演示环境允许的写操作白名单。
 *
 * 判断依据是**路径 + 方法**，不是角色——角色可以改，路径不能。
 * 每条都要能说清"为什么演示需要它"。
 */
function isDemoWriteAllowed(pathname) {
  // 登录 / 登出 / 首次初始化（初始化只在空库时有效，且需要口令）
  if (/^\/api\/v2\/auth\/(login|logout|setup)$/.test(pathname)) return true;
  // 发起问答：演示的核心动作
  if (/^\/api\/v2\/turns$/.test(pathname)) return true;
  // 问答的反馈与采用（"哪个更有帮助"、采用某条答案）
  if (/^\/api\/v2\/turns\/[\w-]+\/(feedback|adopt|stop)$/.test(pathname)) return true;
  // 新建会话（提问时会自动建，但显式新建也是正常演示动作）
  if (/^\/api\/v2\/conversations$/.test(pathname)) return true;
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/preview-env.json") {
      // 前端读它来显示"测试环境"标识。静态文件里不带这个信息，
      // 这样同一份构建产物既能用于测试也能用于生产，标识由服务注入。
      return json(res, 200, { label: ENV_LABEL, demo: true });
    }

    if (url.pathname.startsWith("/api/v2/")) {
      // ── 公网暴露下的写操作闸门 ──
      //
      // 测试版绑在公网端口上，演示账号是 admin，口令可能被扫描到。
      // 单靠口令保护不够：能登录就等于能改授权、建用户、删数据。
      // 所以这里按**路由白名单**放行，而不是按角色。
      //
      // 只放行"看演示"必需的三类写操作：
      //   1. 登录/登出（不登录看不到东西）
      //   2. 发起问答（演示的核心，会写 turn 记录）
      //   3. 反馈/采用（问答体验的一部分）
      // 其余写操作——授权、身份绑定、用户管理、部门、资料上传、配置——
      // 一律 403 并说明原因。这样即使口令泄露，也改不了任何东西。
      const reqMethod = req.method || "GET";
      if (reqMethod !== "GET" && reqMethod !== "HEAD") {
        const allowed = isDemoWriteAllowed(url.pathname);
        if (!allowed) {
          return json(res, 403, {
            error:
              "这是演示环境，只读。授权、用户管理、资料与配置类操作已禁用；" +
              "如需完整功能请在正式环境使用。",
            preview_readonly: true,
          });
        }
      }
      if (!(await ws.handle(req, res, url))) json(res, 404, { error: "missing" });
      return;
    }

    let f = path.join(DIST_DIR, url.pathname === "/" ? "index.html" : url.pathname);
    // 路径穿越防护：解析后必须仍在 DIST_DIR 内
    const resolved = path.resolve(f);
    if (!resolved.startsWith(path.resolve(DIST_DIR))) {
      res.writeHead(403);
      return res.end("forbidden");
    }
    if (!fs.existsSync(resolved)) f = path.join(DIST_DIR, "index.html");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(f)] || "application/octet-stream",
      "X-Preview-Env": "demo-data",
    });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    if (!res.headersSent) json(res, e.status || 500, { error: e.message });
  }
});

await new Promise((r) => server.listen(PORT, BIND, r));

// ───────── 初始化演示账号 ─────────

const base = `http://127.0.0.1:${PORT}/api/v2`;
const setup = await fetch(base + "/auth/setup", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Workbench": "1" },
  body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD, name: "演示管理员" }),
});
if (!setup.ok) {
  const t = await setup.text();
  // 已初始化过不算错误（重启场景）
  if (!/已|exists|initialized/i.test(t)) {
    console.error(`[preview] 初始化账号失败：${setup.status} ${t.slice(0, 200)}`);
  }
}

await ws.start();

console.log(
  JSON.stringify({
    ok: true,
    listening: `http://${BIND}:${PORT}`,
    data_dir: DATA_DIR,
    dist_dir: DIST_DIR,
    label: ENV_LABEL,
    upstream: "demo-stub (非真实数据)",
    account: ADMIN_USER,
  }),
);
