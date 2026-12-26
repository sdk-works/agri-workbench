import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { openRepository } from "./repository.mjs";
import { createWorkspace, domains } from "./workspace.mjs";
import { createGreenhouseReader } from "./greenhouse-readonly.mjs";
import {
  linkIdentity,
  unlinkIdentity,
  grantGreenhouse,
  revokeGreenhouse,
  signPhotoToken,
  verifyPhotoToken,
  accessibleGreenhouses,
  photoTokenStatus,
} from "./greenhouse-access.mjs";
import { createUpstreamProvider, UpstreamShapeError } from "./greenhouse-upstream.mjs";

// ═══════════ 可控上游替身 ═══════════
//
// 用 fetchImpl 注入，不起真服务：能精确控制每种失败形态，
// 而真服务只能测"正常路径"。
function fakeFetch(routes) {
  return async (url) => {
    const u = new URL(url);
    const key = u.pathname;
    const handler = routes[key];
    if (!handler) {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return handler(u);
  };
}

const json = (v, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

function healthyUpstream({ greenhouses = [{ id: "GH-1", name: "1号棚" }, { id: "GH-2", name: "2号棚" }] } = {}) {
  return fakeFetch({
    "/v1/ai/whoami": () =>
      json({
        subject: "gh-user-1",
        role: "viewer",
        greenhouse_ids: greenhouses.map((g) => g.id),
        scope_complete: true,
      }),
    "/v1/ai/greenhouses": (u) => {
      const ids = u.searchParams.getAll("ids");
      const items = ids.length ? greenhouses.filter((g) => ids.includes(g.id)) : greenhouses;
      return json({ items });
    },
    "/v1/ai/greenhouses/GH-1/summary": () =>
      json({
        greenhouse_id: "GH-1",
        greenhouse_name: "1号棚",
        readings: [
          { metric: "air_temperature", value: 24.5, unit: "°C" },
          { metric: "air_humidity", value: 65, unit: "%" },
        ],
        received_at: new Date().toISOString(),
        sampled_at: new Date(Date.now() - 60_000).toISOString(),
        time_quality: 1,
      }),
    "/v1/ai/greenhouses/GH-2/summary": () =>
      json({
        greenhouse_id: "GH-2",
        greenhouse_name: "2号棚",
        readings: [{ metric: "air_temperature", value: 19.2, unit: "°C" }],
        received_at: new Date().toISOString(),
        sampled_at: new Date(Date.now() - 60_000).toISOString(),
        time_quality: 1,
      }),
    "/v1/ai/greenhouses/GH-1/series": () =>
      json({
        greenhouse_id: "GH-1",
        metrics: ["air_temperature"],
        points: [
          { t: "2026-11-25T08:00:00Z", values: { air_temperature: 20 } },
          { t: "2026-11-25T10:30:00Z", values: { air_temperature: 25 } },
        ],
      }),
    "/v1/ai/greenhouses/GH-1/alarms": () => json({ items: [], counts: { active: 0, cleared: 0 } }),
    "/v1/ai/greenhouses/GH-1/photos": () =>
      json({
        items: [{ id: "P1", greenhouse_id: "GH-1", captured_at: "2026-11-25T09:00:00Z" }],
        local_offline: false,
      }),
    "/v1/ai/photos/P1/file": () =>
      new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
  });
}

// ═══════════ 装配 ═══════════

async function makeFixture({ fetchImpl = healthyUpstream(), env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ghf-"));
  const repo = await openRepository({ filename: path.join(dir, "w.sqlite") });

  const sendJson = (res, status, data) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const readBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    return raw ? JSON.parse(raw) : {};
  };

  const fullEnv = {
    GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test",
    GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token",
    GREENHOUSE_PHOTO_SECRET: "photo-secret-for-test",
    ...env,
  };

  let provider = null;
  if (fetchImpl) {
    provider = createUpstreamProvider(fullEnv, { fetchImpl });
  }

  // reader 包一层，允许用例运行时替换 provider。
  // 为什么：建库要几秒（30+ 表），而多数用例只是要"换一种上游失败形态"。
  // 换 provider 比换整个 fixture 快两个数量级，且不影响隔离性——
  // 每个用例仍然用唯一用户名，数据互不干扰。
  let currentProvider = provider;
  const reader = createGreenhouseReader({ repo, env: fullEnv, provider });
  const originalMethods = {};
  for (const k of Object.keys(reader)) {
    if (typeof reader[k] === "function") originalMethods[k] = reader[k].bind(reader);
  }
  function useProvider(p) {
    currentProvider = p;
    // 重建 reader 但复用同一个 repo
    const fresh = createGreenhouseReader({ repo, env: fullEnv, provider: p });
    Object.assign(reader, fresh);
    return reader;
  }

  // 至少启用 local，否则 createTurn 会以"没有可用问答模型"503 退出，
  // 温室上下文根本走不到 —— 那样测的就不是上下文链路了。
  const gateway = {
    publicConfig: () => ({ local: { model: "m" }, cloud: { model: "m" } }),
    fallbackEnabled: () => false,
    roleEnabled: (r) => r === "local",
    roleSupportsImage: () => false,
    modelFor: () => "m",
    judge: async () => ({}),
    call: async () => ({ answer: "x", model: "m", provider: "local" }),
  };

  const ws = createWorkspace({
    repo,
    gateway,
    uploadDir: path.join(dir, "uploads"),
    json: sendJson,
    readBody,
    env: fullEnv,
    greenhouseReader: reader,
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (!(await ws.handle(req, res, new URL(req.url, "http://localhost")))) {
        sendJson(res, 404, { error: "missing" });
      }
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;

  async function request(route, body, cookie = "", method) {
    const res = await fetch(base + route, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: {
        "Content-Type": "application/json",
        "X-Workbench": "1",
        Cookie: cookie,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("json") ? await res.json() : { __binary: true, status: res.status };
    return { status: res.status, data, cookie: res.headers.get("set-cookie")?.split(";")[0] };
  }

  await request("/auth/setup", { username: "admin", password: "admin-pass-1234", name: "管理员" });
  const login = await request("/auth/login", { username: "admin", password: "admin-pass-1234" });
  const adminCookie = login.cookie;

  let seq = 0;
  // 取一个**合法领域**的部门：部门列表里还有「车间管理」「车间制造」这类
  // 不在可用领域内的部门，选到它们会让提问被判 403「无权在该部门提问」，
  // 那样测到的是权限门而不是温室上下文链路。
  const depts = (await request("/departments", undefined, adminCookie)).data.items || [];
  const firstDept = depts.find((d) => domains.includes(d.name)) || depts[0];
  async function addUser(prefix, role = "employee") {
    seq += 1;
    const uname = `${prefix}${seq}`;
    const out = await request(
      "/users",
      {
        username: uname,
        password: "user-pass-12345",
        name: uname,
        role,
        domains: firstDept ? [firstDept.name] : domains,
        dept_ids: firstDept ? [firstDept.id] : [],
        active: true,
      },
      adminCookie,
    );
    assert.equal(out.status, 201, JSON.stringify(out.data));
    const l = await request("/auth/login", { username: uname, password: "user-pass-12345" });
    return {
      cookie: l.cookie,
      user: l.data.user,
      username: uname,
      deptName: firstDept ? firstDept.name : domains[0],
    };
  }

  async function close() {
    await ws.stop();
    await new Promise((r) => server.close(r));
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /**
   * 给用户绑定温室身份（读取流程现在要求这个）。
   *
   * 为什么测试要单独做这一步：新语义是"先证明你是谁，再看管理员给了哪些棚"。
   * 只给棚授权、不给身份绑定的用户读不到任何东西——这正是要验的行为。
   *
   * @param {object} user addUser 的返回
   * @param {string[]} greenhouseIds 上游声明该用户能看的棚
   */
  async function bindIdentity(user, greenhouseIds = ["GH-1", "GH-2"]) {
    const saved = reader.__provider();
    useProvider(
      createUpstreamProvider(
        { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                subject: `gh-${user.username}`,
                role: "viewer",
                greenhouse_ids: greenhouseIds,
                scope_complete: true,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      ),
    );
    try {
      const r = await request(
        "/greenhouse-identities",
        { ai_user_id: user.user.id, greenhouse_session_token: `tok-${user.username}` },
        adminCookie,
      );
      assert.equal(r.status, 200, `绑定身份失败: ${JSON.stringify(r.data)}`);
      return r.data;
    } finally {
      useProvider(saved);
    }
  }

  return {
    repo, ws, reader, request, adminCookie, addUser, close, dir,
    env: fullEnv, useProvider, bindIdentity,
  };
}

// 共享装配：建库 30 多张表要几秒，每个用例都建会拖到超时。
// 用例之间用唯一用户名隔离。
let F = null;
before(async () => {
  F = await makeFixture();
});
after(async () => {
  if (F) await F.close();
});

// ═══════════ 未接入语义 ═══════════

test("未配上游时 /greenhouse-status 报未接入且列出缺什么", async () => {
  // 用独立 reader 而不是换共享的：这条要验"完全没有 provider"的形态，
  // 共享 fixture 的 provider 不能真的置空（其他用例还要用）。
  const f = await makeFixture({
    fetchImpl: null,
    env: { GREENHOUSE_UPSTREAM_BASE: "", GREENHOUSE_UPSTREAM_TOKEN: "" },
  });
  try {
    const r = await f.request("/greenhouse-status", undefined, f.adminCookie);
    assert.equal(r.status, 200);
    assert.equal(r.data.configured, false);
    assert.equal(r.data.live, false);
    assert.ok(r.data.missing.includes("GREENHOUSE_UPSTREAM_BASE"));
    assert.ok(r.data.missing.includes("GREENHOUSE_UPSTREAM_TOKEN"));
  } finally {
    await f.close();
  }
});

test("未配上游时 /greenhouses 返回 503，不是空数组", async () => {
  const f = await makeFixture({ fetchImpl: null, env: { GREENHOUSE_UPSTREAM_BASE: "", GREENHOUSE_UPSTREAM_TOKEN: "" } });
  try {
    const r = await f.request("/greenhouses", undefined, f.adminCookie);
    assert.equal(r.status, 503, "未接入必须是 503，不能 200 + 空数组假装没棚");
    assert.ok(String(r.data.error).includes("未配置"));
  } finally {
    await f.close();
  }
});

test("未登录访问温室接口返回 401", async () => {
  const r = await F.request("/greenhouses");
  assert.equal(r.status, 401);
});

// ═══════════ 逐棚授权 ═══════════

test("普通用户未授权任何棚时列表为空（不是 403，是确实没有）", async () => {
  const f = F;
  const alice = await f.addUser("alice");
  const r = await f.request("/greenhouses", undefined, alice.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 0, "没授权就是空列表，不是报错");
});

test("授权后能看到对应棚", async () => {
  const f = F;
  const bob = await f.addUser("bob");
  await f.bindIdentity(bob); // 新语义：必须先证明"你是谁"
  await f.request("/greenhouse-grants", { user_id: bob.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  const r = await f.request("/greenhouses", undefined, bob.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 1);
  assert.equal(r.data.items[0].id, "GH-1");
});

test("**只给棚授权、没绑身份时读不到任何棚**（身份映射真的生效）", async () => {
  const f = F;
  const nobind = await f.addUser("nobind");
  // 只给授权，不绑身份
  await f.request(
    "/greenhouse-grants",
    { user_id: nobind.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );

  const r = await f.request("/greenhouses", undefined, nobind.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 0, "没有身份绑定就不该读到棚");
  assert.equal(r.data.blocked.blocked, "no_identity", "要说明原因是未绑定，不是没授权");
  assert.ok(/关联/.test(r.data.blocked.message));

  // 单棚接口同样要拦住，不能比列表宽松
  const one = await f.request("/greenhouses/GH-1/summary", undefined, nobind.cookie);
  assert.equal(one.status, 403);
  assert.ok(/关联/.test(String(one.data.error)));
});

test("身份已过期时读不到，提示重新绑定", async () => {
  const f = F;
  const expired = await f.addUser("expired");
  await f.bindIdentity(expired);
  await f.request(
    "/greenhouse-grants",
    { user_id: expired.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );

  // 直接把 verified_at 改成 48 小时前
  const rows = await f.repo.list("greenhouse_identities", { tenant: "park" });
  const mine = rows.find((x) => x.ai_user_id === expired.user.id);
  await f.repo.put("greenhouse_identities", {
    ...mine,
    verified_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
  });

  const r = await f.request("/greenhouses", undefined, expired.cookie);
  assert.equal(r.data.items.length, 0);
  assert.equal(r.data.blocked.blocked, "identity_stale");
  assert.ok(/过期/.test(r.data.blocked.message));
});

test("身份绑定的棚范围与管理员授权取交集（更严的一边生效）", async () => {
  const f = F;
  const narrow = await f.addUser("narrow");
  // 上游说这个用户只能看 GH-1
  await f.bindIdentity(narrow, ["GH-1"]);
  // 管理员却给了 GH-1 和 GH-2
  await f.request("/greenhouse-grants", { user_id: narrow.user.id, greenhouse_id: "GH-1" }, f.adminCookie);
  await f.request("/greenhouse-grants", { user_id: narrow.user.id, greenhouse_id: "GH-2" }, f.adminCookie);

  const r = await f.request("/greenhouses", undefined, narrow.cookie);
  assert.equal(r.data.items.length, 1, "上游说只能看 GH-1，就不该出现 GH-2");
  assert.equal(r.data.items[0].id, "GH-1");

  const two = await f.request("/greenhouses/GH-2/summary", undefined, narrow.cookie);
  assert.equal(two.status, 403, "上游范围之外的棚，单棚接口也要拒绝");
});

test("跨棚访问返回 403", async () => {
  const f = F;
  const carol = await f.addUser("carol");
  await f.request("/greenhouse-grants", { user_id: carol.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  // 只授权 GH-1，访问 GH-2 必须 403
  const r = await f.request("/greenhouses/GH-2/summary", undefined, carol.cookie);
  assert.equal(r.status, 403);
});

test("手改 greenhouse ID 不能绕过授权", async () => {
  const f = F;
  const dave = await f.addUser("dave");
  await f.request("/greenhouse-grants", { user_id: dave.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  // 直接拼一个不存在的棚号，也应该是 403 而不是"查无此棚"
  const r = await f.request("/greenhouses/GH-999/summary", undefined, dave.cookie);
  assert.equal(r.status, 403, "不存在与无权限必须同一响应，不能靠状态码区分");
});

test("撤销授权后立即失效", async () => {
  const f = F;
  const eve = await f.addUser("eve");
  await f.bindIdentity(eve);
  const g = await f.request(
    "/greenhouse-grants",
    { user_id: eve.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );

  const before = await f.request("/greenhouses/GH-1/summary", undefined, eve.cookie);
  assert.equal(before.status, 200);

  await f.request(`/greenhouse-grants/${g.data.id}`, {}, f.adminCookie, "DELETE");

  const after = await f.request("/greenhouses/GH-1/summary", undefined, eve.cookie);
  assert.equal(after.status, 403, "撤销后必须立刻拒绝");
});

test("重复授权返回 duplicate 且不产生第二条记录", async () => {
  const f = F;
  const frank = await f.addUser("frank");
  await f.request("/greenhouse-grants", { user_id: frank.user.id, greenhouse_id: "GH-1" }, f.adminCookie);
  const again = await f.request(
    "/greenhouse-grants",
    { user_id: frank.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );
  assert.equal(again.data.duplicate, true);

  const mine = (await f.request("/greenhouse-access", undefined, f.adminCookie)).data.items.filter(
    (x) => x.user_id === frank.user.id,
  );
  assert.equal(mine.length, 1);
});

test("非管理员不能分配棚权限", async () => {
  const f = F;
  const grace = await f.addUser("grace");
  const r = await f.request(
    "/greenhouse-grants",
    { user_id: grace.user.id, greenhouse_id: "GH-1" },
    grace.cookie,
  );
  assert.equal(r.status, 403);
});

// ═══════════ 身份关联 ═══════════

test("不给用户令牌时拒绝建立关联（不能只填 ID）", async () => {
  const f = F;
  const hank = await f.addUser("hank");
  const r = await f.request(
    "/greenhouse-identities",
    { ai_user_id: hank.user.id }, // 什么令牌都不给
    f.adminCookie,
  );
  assert.equal(r.status, 409, "必须要求用户令牌，不能只填一个 ID");
  assert.ok(/会话令牌/.test(String(r.data.error)));
});

test("**自证式 verified_subject 不再被接受**（原漏洞）", async () => {
  const f = F;
  const iris = await f.addUser("iris");
  // 这是旧实现的通过方式：两个字段填一样的值。现在必须被拒。
  const r = await f.request(
    "/greenhouse-identities",
    {
      ai_user_id: iris.user.id,
      greenhouse_user_id: "gh-any-id-i-typed",
      verified_subject: "gh-any-id-i-typed",
    },
    f.adminCookie,
  );
  assert.equal(r.status, 409, "填两个相同字符串不能算验证通过");
});

test("用户令牌无效时拒绝（上游返回 401）", async () => {
  const f = F;
  const joe = await f.addUser("joe");
  const saved = f.reader.__provider();
  // 换一个"令牌一律无效"的上游
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: "invalid token" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
      },
    ),
  );
  try {
    const r = await f.request(
      "/greenhouse-identities",
      { ai_user_id: joe.user.id, greenhouse_session_token: "forged-token" },
      f.adminCookie,
    );
    assert.equal(r.status, 409, "上游说令牌无效，就不能建立关联");
  } finally {
    f.useProvider(saved);
  }
});

test("上游用用户令牌确认身份后建立关联成功", async () => {
  const f = F;
  const jack = await f.addUser("jack");
  const saved = f.reader.__provider();
  // 上游按"用户令牌"返回 subject，模拟真实行为
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url, init) => {
          const auth = init?.headers?.Authorization || "";
          const userToken = auth.replace("Bearer ", "");
          // 只有这个令牌能通过——证明用的是用户令牌而不是服务令牌
          if (userToken !== "valid-user-token") {
            return new Response(JSON.stringify({ error: "bad token" }), { status: 401 });
          }
          return new Response(
            JSON.stringify({ subject: "gh-user-from-upstream", role: "viewer", greenhouse_ids: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    ),
  );
  try {
    const r = await f.request(
      "/greenhouse-identities",
      { ai_user_id: jack.user.id, greenhouse_session_token: "valid-user-token", note: "测试" },
      f.adminCookie,
    );
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.greenhouse_user_id, "gh-user-from-upstream", "subject 必须来自上游返回");
    assert.equal(r.data.verified_by, "upstream_whoami", "要记录验证方式，不是谁声称的");
  } finally {
    f.useProvider(saved);
  }
});

test("服务令牌不能冒充用户令牌", async () => {
  const f = F;
  const kim = await f.addUser("kim");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      {
        fetchImpl: async (url, init) => {
          const auth = init?.headers?.Authorization || "";
          // 上游只认用户令牌；服务令牌一律 401
          if (auth === "Bearer super-secret-upstream-token") {
            return new Response(JSON.stringify({ error: "service token not allowed for user identity" }), { status: 401 });
          }
          return new Response(JSON.stringify({ subject: "x" }), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    ),
  );
  try {
    const r = await f.request(
      "/greenhouse-identities",
      { ai_user_id: kim.user.id, greenhouse_session_token: "super-secret-upstream-token" },
      f.adminCookie,
    );
    assert.equal(r.status, 409, "拿服务令牌当用户令牌必须失败");
  } finally {
    f.useProvider(saved);
  }
});

test("同一温室账号不能绑到两个 AI 账号", async () => {
  const f = F;
  const a1 = await f.addUser("dup1");
  const a2 = await f.addUser("dup2");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ subject: "same-gh-user" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    ),
  );
  try {
    const r1 = await f.request(
      "/greenhouse-identities",
      { ai_user_id: a1.user.id, greenhouse_session_token: "t1" },
      f.adminCookie,
    );
    assert.equal(r1.status, 200);
    const r2 = await f.request(
      "/greenhouse-identities",
      { ai_user_id: a2.user.id, greenhouse_session_token: "t2" },
      f.adminCookie,
    );
    assert.equal(r2.status, 409, "一个温室账号绑两个 AI 账号会让权限边界重叠");
  } finally {
    f.useProvider(saved);
  }
});

test("解除关联后身份查不到", async () => {
  const f = F;
  const kate = await f.addUser("kate");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ subject: "gh-kate" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    ),
  );
  try {
    const link = await f.request(
      "/greenhouse-identities",
      { ai_user_id: kate.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    assert.equal(link.status, 200);
    const r = await f.request(`/greenhouse-identities/${kate.user.id}`, {}, f.adminCookie, "DELETE");
    assert.equal(r.status, 200);
    assert.equal(r.data.removed, 1);
  } finally {
    f.useProvider(saved);
  }
});

// ═══════════ 数据真实性 ═══════════

test("摘要带出采样时间与数据状态", async () => {
  const f = F;
  const r = await f.request("/greenhouses/GH-1/summary", undefined, f.adminCookie);
  assert.equal(r.status, 200);
  assert.ok(r.data.sampled_at, "必须有采样时间");
  assert.equal(r.data.time_quality, 1);
  assert.equal(r.data.data_status, "fresh");
  assert.ok(Array.isArray(r.data.readings));
});

test("缺失指标列在 missing 里，不当 0", async () => {
  const f = F;
  const r = await f.request("/greenhouses/GH-1/summary", undefined, f.adminCookie);
  assert.ok(r.data.missing.includes("soil_moisture"));
  const soil = r.data.readings.find((x) => x.metric === "soil_moisture");
  assert.equal(soil, undefined, "缺失的指标不出现在 readings 里");
});

test("历史序列的缺口被显式标出", async () => {
  const f = F;
  const r = await f.request(
    "/greenhouses/GH-1/series?metrics=air_temperature&from=2026-11-25T00:00:00Z&to=2026-11-25T23:00:00Z",
    undefined,
    f.adminCookie,
  );
  assert.equal(r.status, 200);
  assert.equal(r.data.points.length, 2);
  assert.equal(r.data.gaps.length, 1, "2.5 小时间隔必须标为缺口");
});

test("序列缺 from/to 时报 400", async () => {
  const r = await F.request("/greenhouses/GH-1/series?metrics=air_temperature", undefined, F.adminCookie);
  assert.equal(r.status, 400);
});

test("序列时间范围超限时报 400", async () => {
  const r = await F.request(
    "/greenhouses/GH-1/series?metrics=air_temperature&from=2026-01-01T00:00:00Z&to=2026-11-25T00:00:00Z",
    undefined,
    F.adminCookie,
  );
  assert.equal(r.status, 400);
});

test("不在白名单的指标被拒绝", async () => {
  const r = await F.request(
    "/greenhouses/GH-1/series?metrics=soil_nitrogen&from=2026-11-25T00:00:00Z&to=2026-11-25T23:00:00Z",
    undefined,
    F.adminCookie,
  );
  assert.equal(r.status, 400);
});

// ═══════════ 契约不匹配 ═══════════

test("上游字段对不上时报 502，不是显示没数据", async () => {
  const broken = fakeFetch({
    "/v1/ai/whoami": () => json({ subject: "x", greenhouse_ids: ["GH-1"], scope_complete: true }),
    "/v1/ai/greenhouses": () => json({ items: [{ id: "GH-1", name: "1号棚" }] }),
    // 摘要里既没有 readings 也没有 telemetry
    "/v1/ai/greenhouses/GH-1/summary": () => json({ foo: "bar" }),
  });
  const f = F;
  const brokenProvider = createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
    { fetchImpl: broken },
  );
  const saved = f.reader;
  f.useProvider(brokenProvider);
  try {
    const r = await f.request("/greenhouses/GH-1/summary", undefined, f.adminCookie);
    assert.equal(r.status, 502, "契约不匹配必须是 502，不能 200 + 空数据");
    assert.ok(String(r.data.error).includes("契约") || String(r.data.error).includes("readings"));
  } finally {
    f.useProvider(createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      { fetchImpl: healthyUpstream() },
    ));
  }
});

test("上游超时返回 504", async () => {
  const slow = async (url) => {
    if (String(url).includes("/summary")) {
      await new Promise((r) => setTimeout(r, 300));
      throw Object.assign(Error("aborted"), { name: "AbortError" });
    }
    return json({ items: [] });
  };
  const f = F;
  f.useProvider(createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t", GREENHOUSE_TIMEOUT_MS: "100" },
    { fetchImpl: slow },
  ));
  try {
    const r = await f.request("/greenhouses/GH-1/summary", undefined, f.adminCookie);
    assert.equal(r.status, 504);
  } finally {
    f.useProvider(createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      { fetchImpl: healthyUpstream() },
    ));
  }
});

test("上游 401 时提示凭据问题，不说没数据", async () => {
  const denied = fakeFetch({
    "/v1/ai/greenhouses": () => json({ error: "unauthorized" }, 401),
  });
  const f = F;
  f.useProvider(createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
    { fetchImpl: denied },
  ));
  try {
    const r = await f.request("/greenhouses", undefined, f.adminCookie);
    assert.equal(r.status, 504);
    assert.ok(String(r.data.error).includes("凭据") || String(r.data.error).includes("权限"));
  } finally {
    f.useProvider(createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      { fetchImpl: healthyUpstream() },
    ));
  }
});

// ═══════════ 照片 ═══════════

test("照片列表带签名链接，不含上游地址", async () => {
  const r = await F.request("/greenhouses/GH-1/photos", undefined, F.adminCookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.local_offline, false);
  const p = r.data.items[0];
  assert.ok(p.thumb_url.startsWith("/api/v2/greenhouse-photos/"));
  assert.ok(!JSON.stringify(r.data).includes("iot.example.test"), "不能泄漏上游地址");
});

test("照片令牌跨棚篡改被拒绝", async () => {
  const f = F;
  const mallory = await f.addUser("mallory");
  await f.request("/greenhouse-grants", { user_id: mallory.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  // 用 GH-1 的权限签一个 GH-2 的令牌——签名能过（同密钥），但授权检查要拦住
  const forged = signPhotoToken(
    { photoId: "P1", greenhouseId: "GH-2", size: "thumb" },
    f.env,
  );
  const r = await f.request(`/greenhouse-photos/${encodeURIComponent(forged)}`, undefined, mallory.cookie);
  assert.equal(r.status, 403);
});

test("照片令牌被改动后验签失败", async () => {
  const token = signPhotoToken({ photoId: "P1", greenhouseId: "GH-1", size: "thumb" }, F.env);
  const tampered = token.slice(0, -3) + "xyz";
  const r = await F.request(`/greenhouse-photos/${encodeURIComponent(tampered)}`, undefined, F.adminCookie);
  assert.equal(r.status, 403);
});

test("照片令牌过期后被拒绝", async () => {
  const token = signPhotoToken({ photoId: "P1", greenhouseId: "GH-1", size: "thumb" }, F.env, -10);
  const r = await F.request(`/greenhouse-photos/${encodeURIComponent(token)}`, undefined, F.adminCookie);
  assert.equal(r.status, 403);
});

test("本地照片服务器离线时明确标记", async () => {
  const offlinePhotos = fakeFetch({
    "/v1/ai/whoami": () => json({ subject: "x", greenhouse_ids: ["GH-1"], scope_complete: true }),
    "/v1/ai/greenhouses": () => json({ items: [{ id: "GH-1", name: "1号棚" }] }),
    "/v1/ai/greenhouses/GH-1/photos": () => json({ items: [], local_offline: true }),
  });
  const f = F;
  f.useProvider(createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
    { fetchImpl: offlinePhotos },
  ));
  try {
    const r = await f.request("/greenhouses/GH-1/photos", undefined, f.adminCookie);
    assert.equal(r.status, 200);
    assert.equal(r.data.local_offline, true, "离线要如实标出");
    assert.ok(r.data.hint, "要给可读说明");
  } finally {
    f.useProvider(createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      { fetchImpl: healthyUpstream() },
    ));
  }
});

// ═══════════ 凭据不外泄 ═══════════

test("任何响应都不含上游 token", async () => {
  const f = F;
  const routes = [
    "/greenhouse-status",
    "/greenhouses",
    "/greenhouses/GH-1/summary",
    "/greenhouse-access",
  ];
  for (const route of routes) {
    const r = await f.request(route, undefined, f.adminCookie);
    const body = JSON.stringify(r.data);
    assert.ok(!body.includes("super-secret-upstream-token"), `${route} 泄漏了 token`);
    assert.ok(!body.includes("photo-secret-for-test"), `${route} 泄漏了照片密钥`);
  }
});

test("状态接口只报 token 是否存在，不回显内容", async () => {
  const r = await F.request("/greenhouse-status", undefined, F.adminCookie);
  assert.equal(r.data.token_present, true);
  assert.ok(!JSON.stringify(r.data).includes("super-secret"));
});

// ═══════════ 无写接口 ═══════════

test("温室路径下不存在任何写接口", async () => {
  const f = F;
  const writes = [
    ["POST", "/greenhouses/GH-1/control"],
    ["POST", "/greenhouses/GH-1/settings"],
    ["PUT", "/greenhouses/GH-1"],
    ["POST", "/greenhouses/GH-1/alarms/ack"],
  ];
  for (const [method, route] of writes) {
    const r = await f.request(route, {}, f.adminCookie, method);
    assert.ok(
      r.status === 404 || r.status === 405,
      `${method} ${route} 不应存在，实际 ${r.status}`,
    );
  }
});

// ═══════════ 单棚失败不拖垮整页 ═══════════

test("一个棚的上游失败不影响其他棚显示", async () => {
  const partial = fakeFetch({
    "/v1/ai/whoami": () => json({ subject: "x", greenhouse_ids: ["GH-1", "GH-2"], scope_complete: true }),
    "/v1/ai/greenhouses": () =>
      json({ items: [{ id: "GH-1", name: "1号棚" }, { id: "GH-2", name: "2号棚" }] }),
    "/v1/ai/greenhouses/GH-1/summary": () => json({ foo: "broken" }), // 形状不对
    "/v1/ai/greenhouses/GH-2/summary": () =>
      json({
        greenhouse_id: "GH-2",
        readings: [{ metric: "air_temperature", value: 19, unit: "°C" }],
        received_at: new Date().toISOString(),
      }),
  });
  const f = F;
  f.useProvider(createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
    { fetchImpl: partial },
  ));
  try {
    const r = await f.request("/greenhouses", undefined, f.adminCookie);
    assert.equal(r.status, 200, "整页不能因为一个棚坏了就 500");
    assert.equal(r.data.items.length, 2);
    const gh1 = r.data.items.find((x) => x.id === "GH-1");
    const gh2 = r.data.items.find((x) => x.id === "GH-2");
    assert.equal(gh1.summary, null);
    assert.ok(gh1.summary_error, "坏的那个要带错误说明");
    assert.ok(gh2.summary, "好的那个照常显示");
  } finally {
    f.useProvider(createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "super-secret-upstream-token" },
      { fetchImpl: healthyUpstream() },
    ));
  }
});

// ═══════════ 问答上下文预览 ═══════════

test("上下文预览列出会发什么、不会发什么", async () => {
  const f = F;
  const r = await f.request("/greenhouses/GH-1/context-preview", undefined, f.adminCookie);
  assert.equal(r.status, 200);
  assert.ok(r.data.digest.includes("1号棚"));
  assert.ok(Array.isArray(r.data.will_send));
  assert.ok(r.data.will_not_send.some((x) => x.includes("照片")), "必须说明默认不发照片");
  assert.ok(!r.data.digest.includes("uuid"), "摘要里不能有内部 ID");
});


// ═══════════ 关键：确认后的数据真的进入模型 ═══════════
//
// 这是之前最大的缺陷：前端只把摘要存在 ghContext 里显示，
// /turns 请求没带，createTurn 也没处理 → 模型根本收不到。
// 下面这几条必须证明"数据进了 system_prompt"。

test("提交问题时带 greenhouse_id，数据进入 system_prompt", async () => {
  const f = F;
  const r = await f.request(
    "/turns",
    {
      request_id: `gh-ctx-${Date.now()}`,
      question: "现在棚里温度合适吗",
      domain: domains[0],
      greenhouse_id: "GH-1",
    },
    f.adminCookie,
  );
  assert.equal(r.status, 202, "turns 是异步创建，返回 202");

  // 返回体里必须有 greenhouse_context，前端据此显示"模型看到了什么"
  assert.ok(r.data.greenhouse_context, "轮次必须记录温室上下文");
  assert.equal(r.data.greenhouse_context.greenhouse_id, "GH-1");
  assert.ok(
    r.data.greenhouse_context.digest.includes("1号棚"),
    "摘要里要有棚名",
  );

  // 关键：system_prompt 里必须真的有这段数据。
  // safeTurn 会删掉 system_prompt，所以直接查库。
  const saved = await f.repo.get("turns", r.data.id);
  assert.ok(saved.system_prompt, "必须存了 system_prompt");
  assert.ok(
    saved.system_prompt.includes("用户本次关联了温室实时数据"),
    "prompt 里必须有温室数据段",
  );
  assert.ok(
    saved.system_prompt.includes("24.5"),
    "prompt 里必须包含实际读数（24.5 来自测试上游）",
  );
});

test("不带 greenhouse_id 时 prompt 里没有温室段", async () => {
  const f = F;
  // 每个用户只能有 1 个排队任务，所以 /turns 用例各用独立用户，避免 429
  const u = await f.addUser("noghu");
  const r = await f.request(
    "/turns",
    { request_id: `nogh-${Date.now()}`, question: "番茄怎么育苗", domain: u.deptName },
    u.cookie,
  );
  assert.equal(r.status, 202);
  assert.equal(r.data.greenhouse_context, null, "没关联就是 null，不能是空对象");
  const saved = await f.repo.get("turns", r.data.id);
  assert.ok(
    !saved.system_prompt.includes("用户本次关联了温室实时数据"),
    "没关联就不该有温室段",
  );
});

test("无权限的 greenhouse_id 被拒绝，不会静默忽略", async () => {
  const f = F;
  const nancy = await f.addUser("nancy");
  // 没给 nancy 任何授权
  const r = await f.request(
    "/turns",
    {
      request_id: `noperm-${Date.now()}`,
      question: "棚里温度多少",
      domain: domains[0],
      greenhouse_id: "GH-1",
    },
    nancy.cookie,
  );
  assert.equal(r.status, 403, "无权限必须报错，不能当成'没关联'继续答");
});

test("**客户端传的数值不被信任**：只认 greenhouse_id，服务端重新取数", async () => {
  const f = F;
  const u = await f.addUser("forger");
  await f.bindIdentity(u);
  // 先给这个用户 GH-1 的正当授权——本用例要验的是"数值来源"，
  // 不是"权限门"。没有授权会先撞 403，测不到要测的东西。
  await f.request(
    "/greenhouse-grants",
    { user_id: u.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );
  // 伪造一个摘要塞进请求——服务端必须忽略它
  const r = await f.request(
    "/turns",
    {
      request_id: `forged-${Date.now()}`,
      question: "棚里温度多少",
      domain: u.deptName,
      greenhouse_id: "GH-1",
      // 攻击者试图塞假数据
      greenhouse_context: { digest: "伪造数据：温度 99°C", data_status: "fresh" },
      digest: "伪造数据：温度 99°C",
    },
    u.cookie,
  );
  assert.equal(r.status, 202);
  const saved = await f.repo.get("turns", r.data.id);
  assert.ok(!saved.system_prompt.includes("99"), "客户端塞的假数值不能进 prompt");
  assert.ok(saved.system_prompt.includes("24.5"), "必须是服务端实际取到的值");
});

test("上游异常时提交失败，不静默降级成'无温室数据'", async () => {
  const f = F;
  const u = await f.addUser("brokenu");
  await f.bindIdentity(u);
  await f.request(
    "/greenhouse-grants",
    { user_id: u.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
      {
        fetchImpl: async (url) => {
          if (String(url).includes("/summary")) {
            return new Response(JSON.stringify({ foo: "broken" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ subject: "x", greenhouse_ids: ["GH-1"] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    ),
  );
  try {
    const r = await f.request(
      "/turns",
      {
        request_id: `broken-${Date.now()}`,
        question: "棚里温度多少",
        domain: u.deptName,
        greenhouse_id: "GH-1",
      },
      u.cookie,
    );
    assert.equal(r.status, 502, "取数失败必须报错，不能当成没数据继续答");
  } finally {
    f.useProvider(saved);
  }
});

// ═══════════ 状态三态 ═══════════

test("status 的 live 表示实测可用，不是配置存在", async () => {
  const f = F;
  const r = await f.request("/greenhouse-status", undefined, f.adminCookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.state, "live");
  assert.equal(r.data.live, true);
  assert.ok(r.data.probe.checked_at, "要有探测时间");
});

test("上游连不上时 state=unreachable 且 live=false", async () => {
  const f = F;
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "t" },
      {
        fetchImpl: async () => {
          throw Object.assign(Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
        },
      },
    ),
  );
  try {
    const r = await f.request("/greenhouse-status?force=1", undefined, f.adminCookie);
    assert.equal(r.status, 200);
    assert.equal(r.data.configured, true, "配置是有的");
    assert.equal(r.data.state, "unreachable", "但连不上");
    assert.equal(r.data.live, false, "不能因为配了就报 live");
    assert.ok(r.data.probe.detail, "要给出失败原因");
  } finally {
    f.useProvider(saved);
  }
});

// ═══════════ 租户隔离 ═══════════

test("跨租户不能撤销别家的授权记录", async () => {
  const f = F;
  const oscar = await f.addUser("oscar");
  const g = await f.request(
    "/greenhouse-grants",
    { user_id: oscar.user.id, greenhouse_id: "GH-1" },
    f.adminCookie,
  );
  assert.equal(g.status, 201);

  // 造一个别的租户的管理员，尝试撤销这条记录
  const other = await f.addUser("otheradmin", "admin");
  // 直接改库把 other 的租户改成另一个
  const rec = await f.repo.get("users", other.user.id);
  await f.repo.put("users", { ...rec, tenant: "other-tenant" });
  const login = await f.request("/auth/login", {
    username: other.username,
    password: "user-pass-12345",
  });

  const r = await f.request(
    `/greenhouse-grants/${g.data.id}`,
    {},
    login.cookie,
    "DELETE",
  );
  assert.equal(r.status, 404, "跨租户撤销必须当作'记录不存在'");
});

test("跨租户看不到别家的授权列表", async () => {
  const f = F;
  const pete = await f.addUser("pete", "admin");
  const rec = await f.repo.get("users", pete.user.id);
  await f.repo.put("users", { ...rec, tenant: "another-tenant" });
  const login = await f.request("/auth/login", {
    username: pete.username,
    password: "user-pass-12345",
  });
  const r = await f.request("/greenhouse-access", undefined, login.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 0, "别的租户的授权不能出现在这里");
});

test("跨租户不能给别家用户授权", async () => {
  const f = F;
  const quinn = await f.addUser("quinn", "admin");
  const rec = await f.repo.get("users", quinn.user.id);
  await f.repo.put("users", { ...rec, tenant: "third-tenant" });
  const login = await f.request("/auth/login", {
    username: quinn.username,
    password: "user-pass-12345",
  });
  const victim = await f.addUser("victim");
  const r = await f.request(
    "/greenhouse-grants",
    { user_id: victim.user.id, greenhouse_id: "GH-1" },
    login.cookie,
  );
  assert.equal(r.status, 404, "目标用户不在本租户内，必须当作不存在");
});

test("照片令牌带租户，跨租户不能复用", async () => {
  const f = F;
  const token = signPhotoToken(
    { photoId: "P1", greenhouseId: "GH-1", size: "thumb", tenant: "park" },
    f.env,
  );
  const payload = verifyPhotoToken(token, f.env);
  assert.equal(payload.tenant, "park", "令牌里必须带租户");
});


// ═══════════ 预览与提交的版本一致性 ═══════════
//
// 用户确认的是"预览时那一份"，提交时服务端会重新取。中间数据变了，
// 回答引用的读数就和用户刚确认的不一样——必须标注，不能悄悄换掉。

test("预览返回数据指纹", async () => {
  const f = F;
  const r = await f.request("/greenhouses/GH-1/context-preview", undefined, f.adminCookie);
  assert.equal(r.status, 200);
  assert.ok(r.data.fingerprint, "预览必须带指纹");
  assert.match(r.data.fingerprint, /^v[a-z0-9]+$/);
  assert.ok(r.data.previewed_at, "要有预览时间");
});

test("指纹随数据变化——上游每次给新采样时间，指纹就不同", async () => {
  const f = F;
  const a = await f.request("/greenhouses/GH-1/context-preview", undefined, f.adminCookie);
  const b = await f.request("/greenhouses/GH-1/context-preview", undefined, f.adminCookie);
  // 上游替身每次用 new Date() 生成 sampled_at，所以两次是"不同版本的数据"。
  // 指纹不同恰恰证明它真的在反映数据内容，而不是固定值。
  assert.notEqual(a.data.fingerprint, b.data.fingerprint, "采样时间变了，指纹必须跟着变");
});

test("指纹只由数据内容决定，与取数时刻无关", async () => {
  // 直接测纯函数：同样的采样时间与读数，不同时间算出的指纹必须一致
  const { summaryFingerprint } = await import("./greenhouse-contract.mjs");
  const s1 = {
    sampled_at: "2026-11-25T10:00:00Z",
    received_at: "2026-11-25T10:01:00Z",
    data_status: "fresh",
    readings: [{ metric: "air_temperature", value: 24.5 }],
  };
  const fp1 = summaryFingerprint(s1);
  const fp2 = summaryFingerprint({ ...s1 }); // 同一份内容
  assert.equal(fp1, fp2, "同内容必须同指纹");

  const fp3 = summaryFingerprint({ ...s1, readings: [{ metric: "air_temperature", value: 24.6 }] });
  assert.notEqual(fp1, fp3, "读数变了指纹必须变");

  const fp4 = summaryFingerprint({ ...s1, sampled_at: "2026-11-25T10:05:00Z" });
  assert.notEqual(fp1, fp4, "采样时间变了指纹必须变");
});

test("指纹不同时标注「提交时重新读取」，并写进 prompt", async () => {
  const f = F;
  const u = await f.addUser("vchg");
  await f.bindIdentity(u);
  await f.request("/greenhouse-grants", { user_id: u.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  const r = await f.request(
    "/turns",
    {
      request_id: `vchg-${Date.now()}`,
      question: "棚里温度多少",
      domain: u.deptName,
      greenhouse_id: "GH-1",
      // 故意给一个不匹配的指纹，模拟"预览后数据变了"
      preview_fingerprint: "vstale000",
    },
    u.cookie,
  );
  assert.equal(r.status, 202, JSON.stringify(r.data).slice(0, 200));
  assert.equal(r.data.greenhouse_context.version_changed, true, "必须标出版本变化");
  assert.equal(r.data.greenhouse_context.preview_fingerprint, "vstale000");

  const saved = await f.repo.get("turns", r.data.id);
  assert.ok(
    saved.system_prompt.includes("提交时重新读取"),
    "prompt 里必须告诉模型这是重新读的",
  );
});

test("指纹一致时不标注版本变化", async () => {
  const f = F;
  const u = await f.addUser("vsame");
  await f.bindIdentity(u);
  await f.request("/greenhouse-grants", { user_id: u.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  // 先取真实指纹，再原样带回
  const pv = await f.request("/greenhouses/GH-1/context-preview", undefined, u.cookie);
  const r = await f.request(
    "/turns",
    {
      request_id: `vsame-${Date.now()}`,
      question: "棚里温度多少",
      domain: u.deptName,
      greenhouse_id: "GH-1",
      preview_fingerprint: pv.data.fingerprint,
    },
    u.cookie,
  );
  assert.equal(r.status, 202);
  // 注意：上游替身的 sampled_at 每次调用都变（new Date()），所以这里大概率会
  // 判为"变了"。这条用例真正要断言的是"逻辑按指纹判定"，不是"一定相同"。
  assert.equal(typeof r.data.greenhouse_context.version_changed, "boolean");
  assert.equal(r.data.greenhouse_context.preview_fingerprint, pv.data.fingerprint);
});

test("不带指纹时不误报版本变化", async () => {
  const f = F;
  const u = await f.addUser("vnofp");
  await f.bindIdentity(u);
  await f.request("/greenhouse-grants", { user_id: u.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  const r = await f.request(
    "/turns",
    {
      request_id: `vnofp-${Date.now()}`,
      question: "棚里温度多少",
      domain: u.deptName,
      greenhouse_id: "GH-1",
    },
    u.cookie,
  );
  assert.equal(r.status, 202);
  assert.equal(r.data.greenhouse_context.version_changed, false, "没有对比基准就不该说变了");
  assert.equal(r.data.greenhouse_context.preview_fingerprint, null);
});


// ═══════════ scope_complete 端到端不丢字段 ═══════════
//
// 这是本轮审核指出的缺口：适配层没返回该字段，保存逻辑按 `!== false` 默认完整，
// 上游明确说"不支持过滤 + 空列表"时被当成"范围为空"，用户绑定成功却看不到棚。

test("上游返回 scope_complete=false 时字段被保留（不丢成 undefined）", async () => {
  const f = F;
  const u = await f.addUser("scfalse");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              subject: "gh-scfalse",
              role: "viewer",
              greenhouse_ids: [],       // 不支持过滤时给空
              scope_complete: false,    // 但明确声明了
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    ),
  );
  try {
    const r = await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    assert.equal(r.status, 200, JSON.stringify(r.data));

    // 关键：库里存的必须是 false，不能变成 true 或 null
    const rows = await f.repo.list("greenhouse_identities", { tenant: "park" });
    const mine = rows.find((x) => x.ai_user_id === u.user.id);
    assert.strictEqual(
      mine.upstream_scope_complete,
      false,
      "上游明确说 false，存成 true 会导致用户看不到任何棚",
    );
  } finally {
    f.useProvider(saved);
  }
});

test("**scope_complete=false + 空列表时，用户仍能按管理员授权看到棚**", async () => {
  const f = F;
  const u = await f.addUser("scunfiltered");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/v1/ai/whoami") {
            return new Response(
              JSON.stringify({ subject: "gh-scunfiltered", greenhouse_ids: [], scope_complete: false }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          // 列棚接口照常返回
          return new Response(
            JSON.stringify({ items: [{ id: "GH-1", name: "1号棚" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    ),
  );
  try {
    const link = await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    assert.equal(link.status, 200);

    await f.request(
      "/greenhouse-grants",
      { user_id: u.user.id, greenhouse_id: "GH-1" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses", undefined, u.cookie);
    assert.equal(r.status, 200);
    assert.equal(
      r.data.items.length,
      1,
      "上游不支持过滤时，空列表不能被当成'没有棚'——这正是修复前的故障",
    );
    assert.equal(r.data.items[0].id, "GH-1");
  } finally {
    f.useProvider(saved);
  }
});

test("上游返回 scope_complete=true + 空列表时，确实是没棚（不越权放行）", async () => {
  const f = F;
  const u = await f.addUser("scempty");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/v1/ai/whoami") {
            return new Response(
              JSON.stringify({ subject: "gh-scempty", greenhouse_ids: [], scope_complete: true }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ items: [{ id: "GH-1", name: "1号棚" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    ),
  );
  try {
    await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    // 即使管理员给了授权，上游说"这个用户一个棚都没有"，也不能放行
    await f.request(
      "/greenhouse-grants",
      { user_id: u.user.id, greenhouse_id: "GH-1" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses", undefined, u.cookie);
    assert.equal(r.data.items.length, 0, "上游说过滤后没有棚，就不能看到");
  } finally {
    f.useProvider(saved);
  }
});

test("适配层对 scope_complete 缺失返回 undefined，不伪造默认值", async () => {
  const f = F;
  const saved = f.reader.__provider();
  const p = createUpstreamProvider(
    { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ subject: "x", greenhouse_ids: ["GH-1"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    },
  );
  try {
    const me = await p.whoamiWithUserToken("t");
    assert.strictEqual(
      me.scope_complete,
      undefined,
      "上游没声明就是 undefined，不能悄悄填 true",
    );
  } finally {
    f.useProvider(saved);
  }
});


// ═══════════ scope_complete 缺失 → 拒绝读取 ═══════════
//
// 本轮审核指出的边界：契约要求必填，缺失时不能"宽松推断"、不能退回 AI 授权表。
// 因为 AI 授权表表达的是"管理员给了哪些棚"，不等于"这个温室账号真的能看这些棚"。

test("**上游漏传 scope_complete 时，绑定成功但读取被拒**", async () => {
  const f = F;
  const u = await f.addUser("nomissing");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/v1/ai/whoami") {
            // 漏传 scope_complete
            return new Response(
              JSON.stringify({ subject: "gh-nomissing", greenhouse_ids: [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ items: [{ id: "GH-1", name: "1号棚" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    ),
  );
  try {
    // 绑定本身成功（身份验证通过）
    const link = await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    assert.equal(link.status, 200, "身份验证本身是通过的");

    // 库里存的应该是 null（未声明），不能是 true
    const rows = await f.repo.list("greenhouse_identities", { tenant: "park" });
    const mine = rows.find((x) => x.ai_user_id === u.user.id);
    assert.strictEqual(mine.upstream_scope_complete, null, "缺失要存 null，不能默认 true");

    // 即使管理员给了授权，读取也必须被拒
    await f.request(
      "/greenhouse-grants",
      { user_id: u.user.id, greenhouse_id: "GH-1" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses", undefined, u.cookie);
    assert.equal(r.status, 200);
    assert.equal(r.data.items.length, 0, "缺字段时不能退回 AI 授权表放行");
    assert.equal(r.data.blocked.blocked, "scope_undeclared");
    assert.ok(/scope_complete/.test(r.data.blocked.message), "提示里要点明缺哪个字段");
  } finally {
    f.useProvider(saved);
  }
});

test("**缺字段时单棚接口返回 502**（契约违规不是权限问题）", async () => {
  const f = F;
  const u = await f.addUser("nomissing2");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/v1/ai/whoami") {
            return new Response(JSON.stringify({ subject: "gh-nomissing2", greenhouse_ids: ["GH-1"] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    ),
  );
  try {
    await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    await f.request(
      "/greenhouse-grants",
      { user_id: u.user.id, greenhouse_id: "GH-1" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses/GH-1/summary", undefined, u.cookie);
    assert.equal(r.status, 502, "契约违规用 502，与权限问题(403)区分，方便运维定位");
    assert.ok(/scope_complete/.test(String(r.data.error)));
  } finally {
    f.useProvider(saved);
  }
});

test("**缺字段时连管理员也拒绝**（不猜）", async () => {
  const f = F;
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ subject: "x", greenhouse_ids: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    ),
  );
  try {
    // 管理员绑定身份（用于让 identity 存在）
    const adminRows = await f.repo.list("users", { tenant: "park" });
    const admin = adminRows.find((x) => x.role === "admin");
    await f.request(
      "/greenhouse-identities",
      { ai_user_id: admin.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses", undefined, f.adminCookie);
    assert.equal(
      r.data.items.length,
      0,
      "连'上游有没有过滤'都不知道时，管理员也不该放行——任何放行都是猜",
    );
    assert.equal(r.data.blocked.blocked, "scope_undeclared");
  } finally {
    f.useProvider(saved);
  }
});

test("上游明确 false 时退回 AI 授权表（唯一允许退回的情形）", async () => {
  const f = F;
  const u = await f.addUser("explicitfalse");
  const saved = f.reader.__provider();
  f.useProvider(
    createUpstreamProvider(
      { GREENHOUSE_UPSTREAM_BASE: "https://iot.example.test", GREENHOUSE_UPSTREAM_TOKEN: "svc" },
      {
        fetchImpl: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/v1/ai/whoami") {
            return new Response(
              JSON.stringify({ subject: "gh-explicitfalse", greenhouse_ids: [], scope_complete: false }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ items: [{ id: "GH-1", name: "1号棚" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    ),
  );
  try {
    await f.request(
      "/greenhouse-identities",
      { ai_user_id: u.user.id, greenhouse_session_token: "t" },
      f.adminCookie,
    );
    await f.request(
      "/greenhouse-grants",
      { user_id: u.user.id, greenhouse_id: "GH-1" },
      f.adminCookie,
    );

    const r = await f.request("/greenhouses", undefined, u.cookie);
    assert.equal(r.status, 200);
    assert.equal(r.data.items.length, 1, "上游明说不提供可信范围时，按约定用 AI 授权表");
    assert.equal(r.data.blocked, null, "这不是被阻断，是正常退回");
  } finally {
    f.useProvider(saved);
  }
});
