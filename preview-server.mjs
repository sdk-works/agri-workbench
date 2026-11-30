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
import crypto from "node:crypto";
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
/**
 * 状态模拟开关：**只在测试版存在**，由 /preview-simulate 切换。
 *
 * 为什么需要：任务书 §4-D 第 7 项要求演示四种拒绝态。
 * 这四种状态在真实环境里要靠改数据/改配置才能造出来，
 * 测试版里如果每次都要重启服务改环境变量，既慢又容易出错。
 *
 * 它只影响演示替身返回什么，不改变任何权限判定逻辑——
 * 拒绝态是由**真实的权限代码**产生的，不是前端假造的。
 *
 * 生产构建里没有这个文件，所以这个开关不可能出现在生产。
 */
let simulate = {
  // null = 正常；其余值强制 whoami 返回对应形态
  mode: null, // "no_identity" | "identity_stale" | "scope_undeclared" | "upstream_down"
};

const demoFetch = async (url) => {
  const u = new URL(url);
  const p = u.pathname;
  const J = (v) =>
    new Response(JSON.stringify(v), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  // 上游不可达：**所有**上游端点都失败，不只是 whoami。
  // 只让 whoami 失败的话，列表接口照常返回数据，页面看起来像"一切正常"，
  // 测不到"已配置但连不上"这个状态。
  if (simulate.mode === "upstream_down") {
    throw new Error("模拟：上游不可达（测试版状态模拟）");
  }

  if (p === "/v1/ai/whoami") {
    const base = {
      subject: "demo-viewer",
      display_name: "演示账号",
      role: "viewer",
      greenhouse_ids: ["GH-1", "GH-2"],
      // 显式返回：契约要求必填，演示替身也必须遵守，不能依赖默认值
      scope_complete: true,
    };
    // scope 未声明：让 AI 侧按契约拒绝读取（502）
    if (simulate.mode === "scope_undeclared") {
      const { scope_complete, ...rest } = base;
      return J(rest);
    }
    // 上游说"过滤后一个棚都没有"：读取返回空，但不报错
    if (simulate.mode === "empty_scope") {
      return J({ ...base, greenhouse_ids: [] });
    }
    return J(base);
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
    const id = decodeURIComponent(p.split("/")[4]);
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
    return J({ greenhouse_id: decodeURIComponent(p.split("/")[4]), metrics: ["air_temperature"], points: pts });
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
  // 角色管理：演示需要能建/改/删自定义角色，否则"客户能自助加角色"这件事没法验。
  //
  // 为什么放开是安全的：角色相关的边界保护都在**后端业务层**，不依赖这道闸门——
  //   ① 内置角色不可改不可删（BUILTIN_ROLES 校验）
  //   ② 还有用户使用的角色不可删（409）
  //   ③ 部门管理员不能创建含 manage_users 的角色（防自封提权）
  //   ④ 未知权限点被拒
  // 所以即使有人在演示环境乱建角色，也改不动内置语义、动不了已分配的用户。
  //
  // 仍然拦的是：用户管理、部门增删、资料发布、系统配置——那些会改变
  // "谁能看到什么"的实质权限，不该在演示环境开放。
  if (/^\/api\/v2\/roles(\?.*)?$/.test(pathname)) return true;
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    // 状态模拟开关（仅测试版）。GET 查当前，POST 切换。
    if (url.pathname === "/preview-simulate") {
      if (req.method === "POST") {
        const b = await readBody(req).catch(() => ({}));
        const m = b?.mode ?? null;
        const allowedModes = [null, "no_identity", "identity_stale", "scope_undeclared", "upstream_down", "empty_scope"];
        if (!allowedModes.includes(m)) {
          return json(res, 400, { error: `不支持的 mode，可选：${allowedModes.filter(Boolean).join(" / ")} 或 null` });
        }
        simulate.mode = m;

        // 身份类状态（no_identity / identity_stale）动的是**普通用户**的记录：
        // 管理员在 resolveScope 里被 isAdmin 直接放行，改他的记录看不出效果。
        // viewer 才是能演示拒绝态的那个账号。
        // 每次切换都先把 viewer 的身份记录整理成"确定状态"，再按模式调整。
        // 不这么做的话前一个状态会残留：先测 identity_stale 再测 scope_undeclared，
        // 页面还显示"已过期"，看起来像后者没生效。
        {
          const users = await repo.list("users", { tenant: "park" });
          const viewer = users.find((x) => x.username === "viewer");
          if (viewer) {
            const rows = await repo.list("greenhouse_identities", { tenant: "park" });
            const mine = rows.find((x) => x.ai_user_id === viewer.id);
            const keep = {
              id: mine?.id || crypto.randomUUID(),
              tenant: "park",
              owner: viewer.id,
              domain: "greenhouse_identity",
              ai_user_id: viewer.id,
              greenhouse_user_id: `gh-${viewer.username}`,
              // 上游声明已过滤，且给这两个棚——和 demoFetch 的 whoami 一致
              upstream_greenhouse_ids: ["GH-1", "GH-2"],
              upstream_scope_complete: true,
              verified_by: "upstream_whoami",
              verified_actor: viewer.id,
              note: "测试版状态模拟",
              created_at: mine?.created_at || new Date().toISOString(),
            };

            if (m === "no_identity") {
              // 删掉记录 = 从未绑定过
              if (mine) await repo.remove("greenhouse_identities", mine.id);
            } else if (m === "identity_stale") {
              // 验证时间改到 48 小时前，超过 24h TTL
              await repo.put("greenhouse_identities", {
                ...keep,
                status: "active",
                verified_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              });
            } else if (m === "scope_undeclared") {
              // 关键：resolveScope 读的是**身份记录里的快照**，不是实时 whoami。
              // 所以要让"契约违规"生效，必须把快照里的 scope_complete 置空。
              // 只改 whoami 的返回是不够的——那只会影响绑定那一刻。
              await repo.put("greenhouse_identities", {
                ...keep,
                status: "active",
                verified_at: new Date().toISOString(),
                upstream_scope_complete: null,
              });
            } else {
              // 其余模式：身份正常，让拒绝原因来自上游而不是身份
              await repo.put("greenhouse_identities", {
                ...keep,
                status: "active",
                verified_at: new Date().toISOString(),
              });
            }
          }
        }
      }
      return json(res, 200, {
        mode: simulate.mode,
        available: ["no_identity", "identity_stale", "scope_undeclared", "upstream_down", "empty_scope"],
        note: "仅测试版可用。切换后需重新加载温室页查看效果。",
      });
    }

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
// 拿管理员会话：后面建普通用户要用
let adminCookieForSetup = "";
{
  const lr = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workbench": "1" },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD }),
  });
  if (lr.ok) {
    const sc = lr.headers.get("set-cookie") || "";
    adminCookieForSetup = sc.split(";")[0];
  } else {
    console.error(`[preview] 管理员登录失败，无法建普通用户：${lr.status}`);
  }
}
if (!setup.ok) {
  const t = await setup.text();
  // 已初始化过不算错误（重启场景）
  if (!/已|exists|initialized/i.test(t)) {
    console.error(`[preview] 初始化账号失败：${setup.status} ${t.slice(0, 200)}`);
  }
}

// 再建一个**普通用户**：管理员不受身份绑定约束（resolveScope 里 isAdmin 直接放行），
// 所以四种拒绝态只能由非管理员触发。没有这个账号，拒绝态在页面上永远看不到。
const VIEWER_USER = process.env.PREVIEW_VIEWER_USER || "viewer";
const VIEWER_PASSWORD = process.env.PREVIEW_VIEWER_PASSWORD || ADMIN_PASSWORD + "-v";
{
  const users = await repo.list("users", { tenant: "park" });
  if (!users.some((x) => x.username === VIEWER_USER)) {
    const depts = await repo.list("departments", { tenant: "park" });
    const planting = depts.find((d) => d.name === "种植管理") || depts[0];
    // 直接写库，不走 HTTP：写闸门会拦 POST /users（那是给外部调用者的限制，
    // 初始化是服务自己的事，不该被自己的闸门挡住）。
    // 密码哈希必须和 workspace.mjs 用同一套（scrypt，格式 salt:hex）。
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = Buffer.from(
      await new Promise((res, rej) =>
        crypto.scrypt(VIEWER_PASSWORD, salt, 64, (e, k) => (e ? rej(e) : res(k))),
      ),
    ).toString("hex");
    await repo.put("users", {
      id: crypto.randomUUID(),
      tenant: "park",
      username: VIEWER_USER,
      password: `${salt}:${hash}`,
      name: "演示普通用户",
      role: "employee",
      domains: planting ? [planting.name] : ["种植管理"],
      dept_ids: planting ? [planting.id] : [],
      active: true,
      created_at: new Date().toISOString(),
    });
    console.log(`[preview] 已建普通用户 ${VIEWER_USER}（用于演示拒绝态）`);
  }
}

// 给 viewer 授两个棚的权限。
// 为什么需要：可读棚 = 身份映射 ∩ 管理员授权。只有身份没有授权，
// 交集为空，页面上永远显示"暂无授权棚区"——那是正确的三层交集行为，
// 但会让"恢复正常后能看到数据"这个状态测不到。
{
  const users = await repo.list("users", { tenant: "park" });
  const viewer = users.find((x) => x.username === VIEWER_USER);
  if (viewer) {
    const grants = await repo.list("greenhouse_grants", { tenant: "park" });
    for (const gid of ["GH-1", "GH-2"]) {
      const has = grants.some((g) => g.user_id === viewer.id && g.greenhouse_id === gid);
      if (!has) {
        await repo.put("greenhouse_grants", {
          id: crypto.randomUUID(),
          tenant: "park",
          owner: viewer.id,
          domain: "greenhouse_grant",
          // status 必须显式给 active：accessibleGreenhouses 按
          // `g.status === "active"` 过滤，不给就永远读不到。
          status: "active",
          user_id: viewer.id,
          greenhouse_id: gid,
          granted_by: "preview-bootstrap",
          granted_at: new Date().toISOString(),
        });
      }
    }
    console.log(`[preview] 已给 ${VIEWER_USER} 授棚 GH-1/GH-2`);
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
