// AI_CONTRACT_R1 真实缺陷复现与回归测试。
// 所有断言调用被测源码的真实函数；模型/上游均为可控替身，不代表真实模型质量或公网耗时。
import test from "node:test";
import assert from "node:assert/strict";
import {
  createUnifiedGreenhouseReader,
} from "../server/unified-greenhouse.mjs";
import {
  normalizeSummary,
  toPromptDigest,
} from "../server/greenhouse-contract.mjs";
import {
  accessibleGreenhouses,
  grantGreenhouse,
  revokeGreenhouse,
} from "../server/greenhouse-access.mjs";

const ghItems = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `gh-${i + 1}`,
    name: `棚${i + 1}`,
    crop: "番茄",
  }));
const user = (tenant = "company:A") => ({ id: "u1", tenant, token: "tok" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeIdentity({
  items = ghItems(3),
  batchUnavailable = false,
  batchHangMs = 0,
  listHangMs = 0,
  summaryHangIds = [],
  failIds = [],
  latencyMs = 5,
  mutateBatch = null,
  addUnrequested = false,
} = {}) {
  const state = {
    calls: [],
    batch_calls: 0,
    summary_calls: 0,
    max_inflight: 0,
    inflight: 0,
  };
  const read = async (u, path) => {
    state.calls.push(path);
    if (path === "/platform/greenhouses") {
      if (listHangMs) await sleep(listHangMs);
      return { items, scope_complete: true };
    }
    if (path.startsWith("/platform/greenhouses/summaries")) {
      state.batch_calls++;
      if (batchHangMs) await sleep(batchHangMs); // 模拟批量接口挂起
      if (batchUnavailable) throw Object.assign(new Error("404"), { status: 404 });
      const ids = new URLSearchParams(path.split("?")[1]).get("ids").split(",");
      const res = {
        items: ids.map((id) =>
          failIds.includes(id)
            ? { greenhouse_id: id, status: 404, detail: "无权限", summary: null }
            : {
                greenhouse_id: id,
                status: 200,
                summary: {
                  greenhouse_id: id,
                  name: `棚${id.slice(3)}`,
                  readings: [
                    { metric: "air_temperature", value: 25.5, unit: "°C" },
                  ],
                  sampled_at: new Date().toISOString(),
                  received_at: new Date().toISOString(),
                  time_quality: 1,
                },
              },
        ),
      };
      if (addUnrequested) {
        res.items.push({
          greenhouse_id: "gh-999",
          status: 200,
          summary: {
            greenhouse_id: "gh-999",
            name: "越界棚",
            readings: [],
          },
        });
      }
      if (mutateBatch) mutateBatch(res);
      return res;
    }
    const m = path.match(/^\/platform\/greenhouses\/([^/]+)\/summary/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      state.summary_calls++;
      state.inflight++;
      state.max_inflight = Math.max(state.max_inflight, state.inflight);
      if (summaryHangIds.includes(id)) await sleep(3000); // 长挂起，必须由超时保护收敛
      else await sleep(latencyMs);
      state.inflight--;
      if (failIds.includes(id)) throw Object.assign(new Error("上游超时"), { status: 504 });
      return {
        greenhouse_id: id,
        name: `棚${id.slice(3)}`,
        readings: [{ metric: "air_temperature", value: 25.5, unit: "°C" }],
        sampled_at: new Date().toISOString(),
        received_at: new Date().toISOString(),
        time_quality: 1,
      };
    }
    throw new Error("unexpected path: " + path);
  };
  return { read, state };
}

// ── R1-03 批量身份校验与降级口径 ────────────────────────────────

test("R1-03a: 批量单项失败且单棚回退也失败时 meta.degraded 不重复", async () => {
  const identity = makeIdentity({ items: ghItems(3), failIds: ["gh-2"] });
  const reader = createUnifiedGreenhouseReader({ identity });
  const r = await reader.list(user());
  assert.deepEqual(
    r.meta.degraded,
    ["gh-2"],
    `degraded 应去重且只含真实降级棚，实际=${JSON.stringify(r.meta.degraded)}`,
  );
  assert.equal(r.items.find((i) => i.id === "gh-2").summary, null);
});

test("R1-03b: 批量返回未请求棚区 → 不误报 fallback，归入 rejected", async () => {
  const identity = makeIdentity({ items: ghItems(2), addUnrequested: true });
  const reader = createUnifiedGreenhouseReader({ identity });
  const r = await reader.list(user());
  assert.equal(r.meta.mode, "batch", `实际 mode=${r.meta.mode}`);
  assert.ok(
    !r.meta.degraded.includes("gh-999"),
    "越界棚已被丢弃而非降级，不能计入 degraded",
  );
  assert.ok(
    (r.meta.rejected || []).includes("gh-999"),
    `身份越界拒绝应记录到 rejected，实际=${JSON.stringify(r.meta.rejected)}`,
  );
});

test("R1-03c: 批量身份错挂但单棚回退成功 → rejected 留痕、degraded 不含该项", async () => {
  const identity = makeIdentity({ items: ghItems(2) });
  const orig = identity.read;
  identity.read = async (u, path) => {
    const res = await orig(u, path);
    if (path.startsWith("/platform/greenhouses/summaries")) {
      res.items[0].summary.greenhouse_id = "gh-other";
    }
    return res;
  };
  const reader = createUnifiedGreenhouseReader({ identity });
  const r = await reader.list(user());
  assert.equal(r.items[0].summary_status, 200);
  assert.ok(!r.meta.degraded.includes("gh-1"));
  assert.ok(
    (r.meta.rejected || []).includes("gh-1"),
    "错挂拒绝必须留痕，不能静默消失",
  );
});

// ── R1-04 超时降级/部分失败 ─────────────────────────────────────

test("R1-04a: 批量接口挂起 → 超时后自动降级逐棚，其他棚存活", async () => {
  const identity = makeIdentity({
    items: ghItems(3),
    batchHangMs: 5000,
    latencyMs: 5,
  });
  const reader = createUnifiedGreenhouseReader({
    identity,
    env: { AI_GREENHOUSE_TIMEOUT_MS: "150" },
  });
  const r = await reader.list(user());
  assert.equal(identity.state.summary_calls, 3, "应回退逐棚拉取");
  assert.equal(r.meta.mode, "fallback");
  assert.ok(r.items.every((i) => i.summary_status === 200));
  const batchSeg = (r.meta.trace?.segments || []).find(
    (s) => s.name === "batch_summary",
  );
  assert.equal(batchSeg?.status, "timeout", "批量超时须在 trace 中显式标注");
});

test("R1-04b: 棚列表接口超时 → 显式 504，不伪造空列表", async () => {
  const identity = makeIdentity({ items: ghItems(3), listHangMs: 5000 });
  const reader = createUnifiedGreenhouseReader({
    identity,
    env: { AI_GREENHOUSE_TIMEOUT_MS: "120" },
  });
  await assert.rejects(
    () => reader.list(user()),
    (e) => e.status === 504 || e.code === "timeout",
  );
});

test("R1-04c: 回退单棚超时 → 单项 degraded 504、其余棚 200", async () => {
  const identity = makeIdentity({
    items: ghItems(3),
    batchUnavailable: true,
    summaryHangIds: ["gh-2"],
    latencyMs: 5,
  });
  const reader = createUnifiedGreenhouseReader({
    identity,
    env: { AI_GREENHOUSE_TIMEOUT_MS: "120", GREENHOUSE_SUMMARY_CONCURRENCY: "2" },
  });
  const r = await reader.list(user());
  const bad = r.items.find((i) => i.id === "gh-2");
  assert.equal(bad.summary_status, 504);
  assert.equal(bad.summary, null);
  assert.equal(r.items.find((i) => i.id === "gh-1").summary_status, 200);
  assert.equal(r.items.find((i) => i.id === "gh-3").summary_status, 200);
});

// ── R1-05 trace 分段与总耗时 ────────────────────────────────────

test("R1-05a: meta.trace 含身份/批量/回退分段与总耗时", async () => {
  const identity = makeIdentity({ items: ghItems(3), batchUnavailable: true });
  const reader = createUnifiedGreenhouseReader({ identity });
  const r = await reader.list(user());
  const trace = r.meta.trace;
  assert.ok(trace && Array.isArray(trace.segments), "必须有结构化 trace 分段");
  const names = trace.segments.map((s) => s.name);
  for (const need of ["list_identity", "batch_summary", "fallback_summary"]) {
    assert.ok(names.includes(need), `缺少分段 ${need}，实际=${names}`);
  }
  assert.equal(trace.segments.find((s) => s.name === "list_identity").calls, 1);
  assert.equal(
    trace.segments.find((s) => s.name === "fallback_summary").calls,
    3,
  );
  assert.ok(trace.total_ms >= 0 && trace.segments.every((s) => s.duration_ms >= 0));
  assert.equal(trace.total_ms, r.meta.elapsed_ms);
});

test("R1-05b: aggregateTurnTrace 汇总请求级分段（服务端口径）", async () => {
  const { aggregateTurnTrace } = await import("../server/ai-trace.mjs");
  const t0 = Date.now();
  const t = aggregateTurnTrace({
    created_at: new Date(t0 - 1000).toISOString(),
    greenhouse_context: { context_ms: 120 },
    candidates: [{ latency_ms: 300 }, { latency_ms: 250 }],
    judge: { status: "completed", result: { latency_ms: 80 } },
    nowMs: t0,
  });
  assert.equal(t.context_ms, 120);
  assert.equal(t.model_ms, 300);
  assert.equal(t.judge_ms, 80);
  assert.ok(t.total_ms >= 1000);
  assert.equal(t.basis, "server_stage_timings_not_browser");
});

// ── R1-01/R1-02 不得把补传/估算数据当实时事实 ──────────────────

test("R1-01a: 过期/离线/无数据时系统提示词不得声称温室实时数据", async () => {
  const { greenhouseRealtimeRule, greenhouseContextSection } = await import(
    "../server/greenhouse-prompt.mjs"
  );
  for (const status of ["stale", "offline", "no_data"]) {
    const rule = greenhouseRealtimeRule({ data_status: status });
    const section = greenhouseContextSection({
      data_status: status,
      digest: "【1号棚】数据已过期\n采样时间：2026-11-25 06:00:00",
    });
    for (const text of [rule, section]) {
      assert.ok(!text.includes("温室实时数据"), `${status} 误称实时: ${text}`);
      assert.ok(!text.includes("当前的实际读数"), `${status} 误称当前读数`);
      assert.ok(!text.includes("当作现场事实"), `${status} 误称现场事实`);
      assert.ok(/不是当前|不得.*实时|非实时/.test(text), `${status} 缺少拒绝实时断言`);
    }
  }
});

test("R1-01b: time_quality=0 即使状态 fresh 也不得称实时数据", async () => {
  const { greenhouseContextSection } = await import(
    "../server/greenhouse-prompt.mjs"
  );
  const section = greenhouseContextSection({
    data_status: "fresh",
    time_quality: 0,
    digest: "【1号棚】时间依据：不可信（可能为断网补传）",
  });
  assert.ok(!section.includes("温室实时数据"));
  assert.ok(!section.includes("当作现场事实"));
  assert.ok(/补传|不可信|非实时/.test(section));
});

test("R1-01c: fresh + time_quality=1 保持正常实时措辞（不误伤）", async () => {
  const { greenhouseRealtimeRule, greenhouseContextSection } = await import(
    "../server/greenhouse-prompt.mjs"
  );
  assert.ok(greenhouseRealtimeRule({ data_status: "fresh", time_quality: 1 }).includes("温室实时数据"));
  assert.ok(
    greenhouseContextSection({
      data_status: "fresh",
      time_quality: 1,
      digest: "【1号棚】数据正常",
    }).includes("【用户本次关联了温室实时数据】"),
  );
});

test("R1-02a: toPromptDigest 对过期/离线/时间不可信数据不写“当前读数”", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const stale = normalizeSummary(
    {
      greenhouse_id: "gh-1",
      greenhouse_name: "1号棚",
      readings: [{ metric: "air_temperature", value: 25.5, unit: "°C" }],
      sampled_at: "2026-11-25T06:00:00Z",
      received_at: "2026-11-25T09:59:00Z",
      time_quality: 1,
    },
    undefined,
    now,
  );
  const d1 = toPromptDigest(stale);
  assert.ok(!d1.includes("当前读数"), `stale digest: ${d1}`);
  assert.ok(/非实时|历史/.test(d1), d1);

  const suspect = normalizeSummary(
    {
      greenhouse_id: "gh-1",
      greenhouse_name: "1号棚",
      readings: [{ metric: "air_temperature", value: 25.5, unit: "°C" }],
      sampled_at: "2026-11-25T09:59:00Z",
      received_at: "2026-11-25T10:00:00Z",
      time_quality: 0,
    },
    undefined,
    now,
  );
  const d2 = toPromptDigest(suspect);
  assert.ok(!d2.includes("当前读数"), `suspect digest: ${d2}`);
  assert.ok(d2.includes("时间依据：不可信"));
});

test("R1-02b: estimated_at 保留为估算依据，不冒充采样时间/新鲜度依据", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const s = normalizeSummary(
    {
      greenhouse_id: "gh-1",
      greenhouse_name: "1号棚",
      readings: [{ metric: "air_temperature", value: 25.5, unit: "°C" }],
      sampled_at: null,
      received_at: "2026-11-25T09:59:00Z",
      estimated_at: "2026-11-25T09:55:00Z",
      time_quality: 1,
    },
    undefined,
    now,
  );
  assert.equal(s.sampled_at, null, "估算时间不得写入 sampled_at");
  assert.equal(s.estimated_at, "2026-11-25T09:55:00.000Z");
  assert.equal(s.time_quality, 0, "无采样时间必须判时间不可信");
  const d = toPromptDigest(s);
  assert.ok(d.includes("估算"), d);
  assert.ok(d.includes("采样时间未知"), d);
  assert.ok(!d.includes("当前读数"), d);
});

// ── R1-06 缓存隔离 ──────────────────────────────────────────────

function fakeRepo() {
  const store = new Map();
  const key = (table, rec) => `${table}:${JSON.stringify([rec.tenant || "", rec.id])}`;
  return {
    async get(table, id) {
      for (const [k, v] of store) {
        if (k.startsWith(table + ":") && v.id === id) return { ...v };
      }
      return null;
    },
    async put(table, rec) {
      store.set(key(table, rec), { ...rec });
    },
    async remove(table, id) {
      for (const [k, v] of store) {
        if (k.startsWith(table + ":") && v.id === id) store.delete(k);
      }
    },
    async list(table, filter = {}) {
      const out = [];
      for (const [k, v] of store) {
        if (!k.startsWith(table + ":")) continue;
        if (filter.tenant && v.tenant !== filter.tenant) continue;
        if (filter.user_id && v.user_id !== filter.user_id) continue;
        out.push({ ...v });
      }
      return out;
    },
  };
}

test("R1-06a: 授权缓存键不因 tenant/id 含分隔符碰撞", async () => {
  const repo = fakeRepo();
  const adminA = { id: "adminA", tenant: "a:1", role: "admin" };
  const adminB = { id: "adminB", tenant: "a", role: "admin" };
  await repo.put("users", { id: "b", tenant: "a:1" });
  await repo.put("users", { id: "1:b", tenant: "a" });
  await grantGreenhouse(repo, adminA, { user_id: "b", greenhouse_id: "gh-A" });
  await grantGreenhouse(repo, adminB, { user_id: "1:b", greenhouse_id: "gh-B" });

  const setA = await accessibleGreenhouses(repo, {
    id: "b",
    tenant: "a:1",
    role: "employee",
  });
  const setB = await accessibleGreenhouses(repo, {
    id: "1:b",
    tenant: "a",
    role: "employee",
  });
  assert.deepEqual([...setA], ["gh-A"]);
  assert.deepEqual([...setB], ["gh-B"]);
});

test("R1-06b: 同租户不同用户、不同租户同 ID 授权互不串；撤销后失效", async () => {
  const repo = fakeRepo();
  const admin = { id: "adm", tenant: "T1", role: "admin" };
  await repo.put("users", { id: "u1", tenant: "T1" });
  await repo.put("users", { id: "u2", tenant: "T1" });
  await repo.put("users", { id: "u1", tenant: "T2" });
  const g1 = await grantGreenhouse(repo, admin, { user_id: "u1", greenhouse_id: "gh-1" });
  await grantGreenhouse(repo, admin, { user_id: "u2", greenhouse_id: "gh-2" });
  const grantOtherTenant = {
    id: "g-other",
    tenant: "T2",
    user_id: "u1",
    greenhouse_id: "gh-9",
    status: "active",
  };
  await repo.put("greenhouse_grants", grantOtherTenant);

  const a = await accessibleGreenhouses(repo, { id: "u1", tenant: "T1", role: "employee" });
  const b = await accessibleGreenhouses(repo, { id: "u2", tenant: "T1", role: "employee" });
  const c = await accessibleGreenhouses(repo, { id: "u1", tenant: "T2", role: "employee" });
  assert.deepEqual([...a], ["gh-1"]);
  assert.deepEqual([...b], ["gh-2"]);
  assert.deepEqual([...c], ["gh-9"]);

  await revokeGreenhouse(repo, admin, g1.id);
  const a2 = await accessibleGreenhouses(repo, { id: "u1", tenant: "T1", role: "employee" });
  assert.equal(a2.size, 0, "撤销后缓存必须立即失效");
});
