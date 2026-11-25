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

  const gateway = {
    publicConfig: () => ({ local: { model: "m" }, cloud: { model: "m" } }),
    fallbackEnabled: () => false,
    roleEnabled: () => false,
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
        domains,
        dept_ids: [],
        active: true,
      },
      adminCookie,
    );
    assert.equal(out.status, 201, JSON.stringify(out.data));
    const l = await request("/auth/login", { username: uname, password: "user-pass-12345" });
    return { cookie: l.cookie, user: l.data.user, username: uname };
  }

  async function close() {
    await ws.stop();
    await new Promise((r) => server.close(r));
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { repo, ws, reader, request, adminCookie, addUser, close, dir, env: fullEnv, useProvider };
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
  await f.request("/greenhouse-grants", { user_id: bob.user.id, greenhouse_id: "GH-1" }, f.adminCookie);

  const r = await f.request("/greenhouses", undefined, bob.cookie);
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 1);
  assert.equal(r.data.items[0].id, "GH-1");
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

test("没有经上游验证的 subject 时拒绝建立关联", async () => {
  const f = F;
  const hank = await f.addUser("hank");
  const r = await f.request(
    "/greenhouse-identities",
    { ai_user_id: hank.user.id, greenhouse_user_id: "gh-999" }, // 没给 verified_subject
    f.adminCookie,
  );
  assert.equal(r.status, 409, "不允许手工填 ID 就绑上");
});

test("声明的 ID 与验证结果不一致时拒绝", async () => {
  const f = F;
  const iris = await f.addUser("iris");
  const r = await f.request(
    "/greenhouse-identities",
    {
      ai_user_id: iris.user.id,
      greenhouse_user_id: "gh-999",
      verified_subject: "gh-different",
    },
    f.adminCookie,
  );
  assert.equal(r.status, 409);
});

test("验证一致时建立关联成功", async () => {
  const f = F;
  const jack = await f.addUser("jack");
  const r = await f.request(
    "/greenhouse-identities",
    {
      ai_user_id: jack.user.id,
      greenhouse_user_id: "gh-user-1",
      verified_subject: "gh-user-1",
      note: "测试关联",
    },
    f.adminCookie,
  );
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
});

test("解除关联后身份查不到", async () => {
  const f = F;
  const kate = await f.addUser("kate");
  await f.request(
    "/greenhouse-identities",
    { ai_user_id: kate.user.id, greenhouse_user_id: "gh-user-1", verified_subject: "gh-user-1" },
    f.adminCookie,
  );
  const r = await f.request(`/greenhouse-identities/${kate.user.id}`, {}, f.adminCookie, "DELETE");
  assert.equal(r.status, 200);
  assert.equal(r.data.removed, 1);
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
