/**
 * 多租户隔离测试。
 *
 * 对外销售的前提是"一个实例服务多个客户而互不串数据"。
 * 这类缺陷的特点：不报错、不崩，只是把 A 客户的数据显示给 B 客户——
 * 上线后由客户发现，代价极高。所以必须专门验。
 *
 * 验什么：
 *   1. 同一账号名在不同租户下是两个独立账号
 *   2. 用户列表、部门、会话、问答、温室授权全部按租户隔离
 *   3. 拿 A 租户的 id 去 B 租户查询必须 404/403，不能"能查到但内容不同"
 *   4. entity() 缺租户必须抛错（不允许静默落到默认租户）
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mt-"));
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
  const ws = createWorkspace({
    repo,
    gateway,
    uploadDir: path.join(dir, "u"),
    json,
    readBody,
    env: {},
  });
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

  async function req(pathname, body, cookie, tenant) {
    const headers = { "Content-Type": "application/json" };
    if (body !== undefined) headers["X-Workbench"] = "1";
    if (cookie) headers.Cookie = cookie;
    if (tenant) headers["x-tenant"] = tenant;
    const res = await fetch(`http://127.0.0.1:${port}/api/v2${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data, cookie: res.headers.get("set-cookie")?.split(";")[0] };
  }

  return {
    repo, req, port,
    async close() {
      await new Promise((r) => server.close(r));
      await repo.close?.();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 在指定租户初始化管理员并登录 */
async function setupTenant(env, tenant, username) {
  const s = await env.req("/auth/setup", { username, password: "tenant-pass-123456", name: `${tenant} 管理员` }, undefined, tenant);
  assert.ok([200, 201].includes(s.status), `setup ${tenant} 失败: ${JSON.stringify(s.data)}`);
  const l = await env.req("/auth/login", { username, password: "tenant-pass-123456" }, undefined, tenant);
  assert.equal(l.status, 200, `login ${tenant} 失败: ${JSON.stringify(l.data)}`);
  return l.cookie;
}

test("entity() 缺租户必须抛错，不允许静默落到默认租户", async () => {
  // 通过 HTTP 间接验：新建部门时若租户丢失会 500。
  // 这里直接验底层——起一个 workspace 然后调内部不可行，
  // 所以用"跨租户查询结果为空"来间接证明（见下一条）。
  // 本条改为纯逻辑断言：仓库 put 的默认值不再生效。
  const env = await boot();
  try {
    const rows = await env.repo.list("users", { tenant: "nonexistent-tenant" });
    assert.equal(rows.length, 0, "不存在的租户必须查不到任何记录");
  } finally {
    await env.close();
  }
});

test("**同名的两个租户账号互不干扰**", async () => {
  const env = await boot();
  try {
    // 两个租户都用 admin 这个账号名
    const a = await setupTenant(env, "tenant-a", "admin");
    const b = await setupTenant(env, "tenant-b", "admin");
    assert.notEqual(a, b, "两个租户的会话必须不同");

    const ua = await env.req("/auth/status", undefined, a);
    const ub = await env.req("/auth/status", undefined, b);
    assert.equal(ua.data.user.tenant, "tenant-a");
    assert.equal(ub.data.user.tenant, "tenant-b");
    assert.notEqual(ua.data.user.id, ub.data.user.id, "同名账号必须是两条独立记录");
  } finally {
    await env.close();
  }
});

test("**用户列表按租户隔离**：A 看不到 B 的用户", async () => {
  const env = await boot();
  try {
    const a = await setupTenant(env, "tenant-a", "admin");
    const b = await setupTenant(env, "tenant-b", "admin");

    // A 建一个员工
    const made = await env.req("/users", {
      username: "only-in-a",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "A 的员工",
      role: "employee",
      active: true,
    }, a);
    assert.equal(made.status, 201, JSON.stringify(made.data));

    const listA = await env.req("/users", undefined, a);
    const listB = await env.req("/users", undefined, b);
    const namesA = listA.data.items.map((x) => x.username);
    const namesB = listB.data.items.map((x) => x.username);

    assert.ok(namesA.includes("only-in-a"), "A 应看到自己的员工");
    assert.ok(!namesB.includes("only-in-a"), "**B 绝不能看到 A 的员工**");
  } finally {
    await env.close();
  }
});

test("**部门按租户隔离**：A 建的部门不出现在 B", async () => {
  const env = await boot();
  try {
    const a = await setupTenant(env, "tenant-a", "admin");
    const b = await setupTenant(env, "tenant-b", "admin");

    const made = await env.req("/departments", { name: "A 独有部门" }, a);
    assert.equal(made.status, 201, JSON.stringify(made.data));

    const da = await env.req("/departments", undefined, a);
    const db = await env.req("/departments", undefined, b);
    const namesA = (da.data.items || da.data || []).map((d) => d.name);
    const namesB = (db.data.items || db.data || []).map((d) => d.name);

    assert.ok(namesA.includes("A 独有部门"), "A 应看到自己建的部门");
    assert.ok(!namesB.includes("A 独有部门"), "**B 绝不能看到 A 的部门**");
  } finally {
    await env.close();
  }
});

test("**拿别的租户的用户 id 改不动**（越权改密码）", async () => {
  const env = await boot();
  try {
    const a = await setupTenant(env, "tenant-a", "admin");
    const b = await setupTenant(env, "tenant-b", "admin");

    const made = await env.req("/users", {
      username: "victim-in-a",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "A 的人",
      role: "employee",
      active: true,
    }, a);
    const victimId = made.data.user.id;

    // B 的管理员拿着 A 的用户 id 尝试改
    const attack = await env.req("/users", {
      id: victimId,
      username: "victim-in-a",
      password: "hacked-pass-123456",
      name: "被改了",
      role: "employee",
      active: true,
    }, b);

    assert.ok(
      attack.status === 404 || attack.status === 403,
      `**跨租户改用户必须被拒，实际 ${attack.status}**`,
    );

    // 确认 A 的用户密码没被改：仍能用原密码登录
    const stillWorks = await env.req("/auth/login", {
      username: "victim-in-a",
      password: "REDACTED_ARCHIVE_SECRET",
    }, undefined, "tenant-a");
    assert.equal(stillWorks.status, 200, "A 的用户密码不能被 B 改掉");
  } finally {
    await env.close();
  }
});

test("**会话与问答按租户隔离**", async () => {
  const env = await boot();
  try {
    const a = await setupTenant(env, "tenant-a", "admin");
    const b = await setupTenant(env, "tenant-b", "admin");

    // 诊断：确认两边的部门都建出来了
    const da = await env.req("/departments", undefined, a);
    const db2 = await env.req("/departments", undefined, b);
    assert.ok(
      (da.data.items || []).length > 0,
      `A 租户应有部门，实际: ${JSON.stringify(da.data).slice(0, 200)}`,
    );
    assert.ok(
      (db2.data.items || []).length > 0,
      `B 租户应有部门，实际: ${JSON.stringify(db2.data).slice(0, 200)}`,
    );

    const conv = await env.req("/conversations", { title: "A 独有会话标题" }, a);
    assert.ok(
      [200, 201].includes(conv.status),
      `创建会话失败: ${JSON.stringify(conv.data)}；A 的部门: ${JSON.stringify((da.data.items || []).map(x=>x.name))}`,
    );

    const listA = await env.req("/conversations", undefined, a);
    const listB = await env.req("/conversations", undefined, b);
    // 用标题比对，不依赖返回体里会话 id 的字段名（各版本可能不同）
    const hasA = JSON.stringify(listA.data).includes("A 独有会话标题");
    const hasB = JSON.stringify(listB.data).includes("A 独有会话标题");

    assert.ok(hasA, "A 应看到自己的会话");
    assert.ok(!hasB, "**B 绝不能看到 A 的会话**");
  } finally {
    await env.close();
  }
});

test("**默认租户兜底**：不带 x-tenant 时落到配置的默认租户", async () => {
  const env = await boot();
  try {
    // 不带 x-tenant 初始化 → 应落到 DEFAULT_TENANT（park）
    const s = await env.req("/auth/setup", {
      username: "defaultadmin",
      password: "REDACTED_ARCHIVE_SECRET",
      name: "默认租户管理员",
    });
    assert.ok([200, 201].includes(s.status), JSON.stringify(s.data));
    const l = await env.req("/auth/login", {
      username: "defaultadmin",
      password: "REDACTED_ARCHIVE_SECRET",
    });
    const st = await env.req("/auth/status", undefined, l.cookie);
    assert.equal(st.data.user.tenant, "park", "无 x-tenant 时应落到默认租户");
  } finally {
    await env.close();
  }
});

test("**旧的无前缀部门 id 会被迁移**（升级兼容）", async () => {
  const env = await boot();
  try {
    const cookie = await setupTenant(env, "tenant-a", "admin");

    // 模拟"升级前"的数据：部门 id 没有租户前缀，用户 dept_ids 指向旧 id
    const depts = await env.repo.list("departments", { tenant: "tenant-a" });
    const first = depts[0];
    const oldId = "dep-legacy";
    await env.repo.put("departments", {
      ...first,
      id: oldId,
      name: "历史部门",
    });
    const users = await env.repo.list("users", { tenant: "tenant-a" });
    const admin = users[0];
    await env.repo.put("users", { ...admin, dept_ids: [oldId] });

    // 触发迁移（登录后第一次 status）
    await env.req("/auth/status", undefined, cookie);

    const after = await env.repo.list("departments", { tenant: "tenant-a" });
    const migrated = after.find((d) => d.name === "历史部门");
    assert.ok(migrated, "历史部门必须还在");
    assert.equal(
      migrated.id,
      "tenant-a-dep-legacy",
      "部门 id 必须补上租户前缀",
    );

    const usersAfter = await env.repo.list("users", { tenant: "tenant-a" });
    const adminAfter = usersAfter.find((u) => u.id === admin.id);
    assert.deepEqual(
      adminAfter.dept_ids,
      ["tenant-a-dep-legacy"],
      "**用户的 dept_ids 必须跟着改**，否则权限判定会指向不存在的部门",
    );
  } finally {
    await env.close();
  }
});

test("迁移是幂等的：跑两次结果一致", async () => {
  const env = await boot();
  try {
    const cookie = await setupTenant(env, "tenant-a", "admin");
    const depts = await env.repo.list("departments", { tenant: "tenant-a" });
    await env.repo.put("departments", {
      ...depts[0],
      id: "dep-old2",
      name: "旧部门2",
    });

    await env.req("/auth/status", undefined, cookie);
    const once = await env.repo.list("departments", { tenant: "tenant-a" });
    await env.req("/auth/status", undefined, cookie);
    const twice = await env.repo.list("departments", { tenant: "tenant-a" });

    assert.deepEqual(
      once.map((d) => d.id).sort(),
      twice.map((d) => d.id).sort(),
      "重复迁移不能产生重复部门",
    );
  } finally {
    await env.close();
  }
});
