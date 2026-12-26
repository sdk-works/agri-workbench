/**
 * 可配置角色测试。
 *
 * 对外销售时客户一定会要"只读审计员""财务"这类角色。
 * 以前角色写死在代码里，加角色要改代码 + 重新发版。
 * 现在角色是数据，客户能自助加。
 *
 * 重点验三件事：
 *   1. 自定义角色能建、能赋予用户、权限真的生效
 *   2. 不能绕过边界：内置角色不可改不可删、有人用的角色不可删
 *   3. 提权防护：部门管理员不能造一个比自己权限更大的角色
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openRepository } from "./repository.mjs";
import { createWorkspace } from "./workspace.mjs";

const gateway = {
  publicConfig: () => ({ local: { model: "t" }, cloud: { model: "t" } }),
  fallbackEnabled: () => false,
  roleEnabled: () => false,
  roleSupportsImage: () => false,
  modelFor: () => "t",
  judge: async () => ({ status: "skipped" }),
  call: async () => ({ answer: "ok", model: "t", provider: "local" }),
};

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rl-"));
  const repo = await openRepository({ filename: path.join(dir, "w.sqlite") });
  const json = (res, s, d) => {
    res.writeHead(s, { "Content-Type": "application/json" });
    res.end(JSON.stringify(d));
  };
  const readBody = async (req) => {
    const c = [];
    for await (const x of req) c.push(x);
    const r = Buffer.concat(c).toString();
    return r ? JSON.parse(r) : {};
  };
  const ws = createWorkspace({ repo, gateway, uploadDir: path.join(dir, "u"), json, readBody, env: {} });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (!(await ws.handle(req, res, url))) json(res, 404, { error: "missing" });
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.message });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  async function req(pathname, body, cookie, method) {
    const headers = { "Content-Type": "application/json" };
    const m = method || (body === undefined ? "GET" : "POST");
    // 非 GET 一律带 CSRF 标记（服务端要求）；漏了会 403 而不是业务错误
    if (m !== "GET") headers["X-Workbench"] = "1";
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(`http://127.0.0.1:${port}/api/v2${pathname}`, {
      method: m,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data, cookie: res.headers.get("set-cookie")?.split(";")[0] };
  }

  return {
    repo, req,
    async close() {
      await new Promise((r) => server.close(r));
      await repo.close?.();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function adminLogin(env) {
  await env.req("/auth/setup", { username: "admin", password: "admin-pass-123456", name: "管理" });
  const l = await env.req("/auth/login", { username: "admin", password: "admin-pass-123456" });
  assert.ok([200, 201].includes(l.status), JSON.stringify(l.data));
  return l.cookie;
}

test("角色列表包含 4 个内置角色 + 权限点清单", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    const r = await env.req("/roles", undefined, c);
    assert.equal(r.status, 200);
    const keys = r.data.items.map((x) => x.key).sort();
    assert.deepEqual(keys, ["admin", "employee", "expert", "manager"]);
    assert.ok(r.data.items.every((x) => x.builtin === true), "内置角色应标 builtin");
    assert.ok(r.data.permissions.length >= 8, "应返回权限点清单供前端勾选");
  } finally {
    await env.close();
  }
});

test("**能建自定义角色，并赋给用户**", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);

    const made = await env.req("/roles", {
      key: "auditor",
      name: "只读审计员",
      permissions: ["view_all_depts"],
    }, c);
    assert.equal(made.status, 201, JSON.stringify(made.data));

    const list = await env.req("/roles", undefined, c);
    const auditor = list.data.items.find((x) => x.key === "auditor");
    assert.ok(auditor, "自定义角色应出现在列表里");
    assert.equal(auditor.builtin, false);
    assert.deepEqual(auditor.permissions, ["view_all_depts"]);

    // 建一个用该角色的用户
    const user = await env.req("/users", {
      username: "auditor1",
      password: "auditor-pass-123456",
      name: "审计员甲",
      role: "auditor",
      active: true,
    }, c);
    assert.equal(user.status, 201, `自定义角色应能赋给用户: ${JSON.stringify(user.data)}`);
    assert.equal(user.data.user.role, "auditor");
  } finally {
    await env.close();
  }
});

test("**自定义角色的权限真的生效**（只读审计员能看全部部门）", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    await env.req("/roles", {
      key: "auditor2",
      name: "审计员2",
      permissions: ["view_all_depts"],
    }, c);
    // 只给一个部门，但有 view_all_depts 应能看到全部部门数据
    const depts = await env.req("/departments", undefined, c);
    const oneDept = depts.data.items[0].id;

    const made = await env.req("/users", {
      username: "auditor2",
      password: "auditor-pass-123456",
      name: "审计员乙",
      role: "auditor2",
      dept_ids: [oneDept],
      active: true,
    }, c);
    assert.equal(made.status, 201, JSON.stringify(made.data));

    const l = await env.req("/auth/login", { username: "auditor2", password: "auditor-pass-123456" });

    // 验证方式：该用户只被分到 1 个部门，但有 view_all_depts，
    // 所以 domainScope 应返回 null（不限），从而能看到别的部门的问题领域。
    // 这比"能不能进团队视图"更直接——团队视图还需要 manage_users，
    // 那是另一个权限点，混在一起验会看不清是哪个生效了。
    const st = await env.req("/auth/status", undefined, l.cookie);
    assert.equal(st.data.user.role, "auditor2");

    // 建一个问题在"另一个部门"，确认审计员能看到该领域（说明未被部门限制）
    const allDepts = (await env.req("/departments", undefined, c)).data.items;
    const otherDept = allDepts.find((d) => d.id !== oneDept);
    assert.ok(otherDept, "应存在另一个部门");

    // 审计员建会话时，若被部门限制就只能选自己那个部门；
    // 有 view_all_depts 则能选任意部门
    const conv = await env.req(
      "/conversations",
      { title: "审计员跨部门", domain: otherDept.name },
      l.cookie,
    );
    assert.equal(
      conv.status,
      200,
      `有 view_all_depts 应能在其他部门提问，实际 ${conv.status}: ${JSON.stringify(conv.data)}`,
    );
  } finally {
    await env.close();
  }
});

test("**不能修改或删除内置角色**", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    const edit = await env.req("/roles", {
      key: "admin",
      name: "改个名",
      permissions: [],
    }, c);
    assert.equal(edit.status, 403, "内置角色不可改");

    const del = await env.req("/roles?key=admin", undefined, c, "DELETE");
    assert.equal(del.status, 403, "内置角色不可删");
  } finally {
    await env.close();
  }
});

test("**还有人用的角色不能删**", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    await env.req("/roles", { key: "temp_role", name: "临时角色", permissions: [] }, c);
    await env.req("/users", {
      username: "tempuser",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "临时用户",
      role: "temp_role",
      active: true,
    }, c);

    const del = await env.req("/roles?key=temp_role", undefined, c, "DELETE");
    assert.equal(del.status, 409, "有人在用就不能删，否则那些用户权限会突然全失效");
    assert.ok(/用户使用/.test(del.data.error), `错误信息应说清原因: ${del.data.error}`);

    // 把用户改走后再删应该成功
    const users = await env.req("/users", undefined, c);
    const temp = users.data.items.find((x) => x.username === "tempuser");
    await env.req("/users", {
      id: temp.id,
      username: "tempuser",
      name: "临时用户",
      role: "employee",
      active: true,
    }, c);
    const del2 = await env.req("/roles?key=temp_role", undefined, c, "DELETE");
    assert.equal(del2.status, 200, "没人用了就应该能删");
  } finally {
    await env.close();
  }
});

test("**未知权限点被拒绝**", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    const r = await env.req("/roles", {
      key: "bogus",
      name: "瞎写",
      permissions: ["delete_everything"],
    }, c);
    assert.equal(r.status, 400, "不能接受未定义的权限点");
    assert.ok(/未知权限点/.test(r.data.error));
  } finally {
    await env.close();
  }
});

test("**部门管理员不能造含用户管理权限的角色**（提权防护）", async () => {
  const env = await boot();
  try {
    const c = await adminLogin(env);
    const depts = await env.req("/departments", undefined, c);
    const oneDept = depts.data.items[0].id;

    // 建一个部门管理员
    const mgr = await env.req("/users", {
      username: "mgr1",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "部门管理员甲",
      role: "manager",
      dept_ids: [oneDept],
      active: true,
    }, c);
    assert.equal(mgr.status, 201, JSON.stringify(mgr.data));
    const ml = await env.req("/auth/login", { username: "mgr1", password: "REDACTED_ARCHIVE_SECRET" });

    // 部门管理员尝试造一个含 manage_users 的角色
    const attack = await env.req("/roles", {
      key: "sneaky",
      name: "偷偷提权",
      permissions: ["manage_users", "view_all_depts"],
    }, ml.cookie);
    assert.equal(
      attack.status,
      403,
      `部门管理员不能创建含用户管理权限的角色，实际 ${attack.status}`,
    );
  } finally {
    await env.close();
  }
});

test("**员工不能发布资料**（守住 async 判定被漏 await 的坑）", async () => {
  // 背景：把 inDomain 从同步改成 async 时，如果某个调用点漏了 await，
  // 判定结果会变成 Promise——Promise 恒为 truthy，等于"永远放行"。
  // 这类缺陷不报错、不崩，只是悄悄把权限开了。
  // 这条测试专门守住发布路径。
  const env = await boot();
  try {
    const c = await adminLogin(env);
    const depts = await env.req("/departments", undefined, c);
    const dept = depts.data.items[0];

    const emp = await env.req("/users", {
      username: "pubemp",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "普通员工",
      role: "employee",
      dept_ids: [dept.id],
      active: true,
    }, c);
    assert.equal(emp.status, 201, JSON.stringify(emp.data));
    const el = await env.req("/auth/login", { username: "pubemp", password: "REDACTED_ARCHIVE_SECRET" });

    // 员工上传一份资料
    const up = await env.req("/documents", {
      name: "测试.txt",
      base64: Buffer.from("番茄温度检查").toString("base64"),
      domain: dept.name,
      source: "现场",
    }, el.cookie);
    assert.equal(up.status, 202, JSON.stringify(up.data));
    const docId = up.data.document.id;

    // 员工尝试发布 → 必须被拒
    const pub = await env.req(
      `/documents/${docId}/publish`,
      { revision: 1, text: "番茄温度检查", checked: true, evidence: "记录" },
      el.cookie,
    );
    assert.equal(
      pub.status,
      403,
      `员工发布必须 403，实际 ${pub.status}: ${JSON.stringify(pub.data)}`,
    );
  } finally {
    await env.close();
  }
});
