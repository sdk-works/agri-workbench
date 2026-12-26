// REVIEW_AI_R1 独立审查回归测试：针对 AI_CONTRACT_R1 修复后的真实集成路径。
// 所有断言调用被测源码真实函数（含 workspace.createTurn 实际生成 system_prompt/ghContext）；
// 上游/模型均为可控替身，不代表真实模型质量或浏览器耗时。
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSummary,
  toPromptDigest,
  summaryFingerprint,
} from "../server/greenhouse-contract.mjs";
import {
  isTrustedRealtimeContext,
  greenhouseRealtimeRule,
  greenhouseContextSection,
} from "../server/greenhouse-prompt.mjs";
import { createUnifiedGreenhouseReader } from "../server/unified-greenhouse.mjs";
import { signPhotoToken } from "../server/greenhouse-access.mjs";
import { aggregateTurnTrace } from "../server/ai-trace.mjs";
import { createWorkspace } from "../server/workspace.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

// ── 真实 createWorkspace.createTurn 集成夹具（内存 repo + 可控 gateway/identity）──
function memRepo() {
  const store = new Map();
  const api = {
    async get(kind, id, tenant) {
      const rec = store.get(kind)?.get(id);
      if (!rec) return null;
      if (tenant && rec.tenant !== tenant) return null;
      return structuredClone(rec);
    },
    async list(kind, filters = {}) {
      let rows = [...(store.get(kind)?.values() || [])];
      for (const [key, val] of Object.entries(filters)) {
        rows = rows.filter((r) => String(r[key] ?? "") === String(val));
      }
      return rows.map((r) => structuredClone(r));
    },
    async put(kind, rec) {
      if (!store.has(kind)) store.set(kind, new Map());
      store.get(kind).set(rec.id, structuredClone(rec));
      return structuredClone(rec);
    },
    async remove(kind, id) {
      store.get(kind)?.delete(id);
    },
  };
  return { ...api, transaction: (fn) => fn(api), _store: store };
}

function fakeGateway() {
  return {
    call: async () => { throw Object.assign(new Error("模型上游失败"), { code: "upstream_error" }); },
    roleEnabled: (role) => role === "local",
    modelFor: (role) => (role === "local" ? "test-local-model" : ""),
    publicConfig: () => ({}),
    fallbackEnabled: () => false,
    judge: async () => {
      throw new Error("judge not used in createTurn test");
    },
  };
}

function makeSummaryIdentity(summaryRaw) {
  return {
    async read(u, path) {
      if (path === `/platform/greenhouses/gh-1/summary`) {
        return { ...summaryRaw, greenhouse_id: "gh-1" };
      }
      throw Object.assign(new Error("unexpected path: " + path), { status: 500 });
    },
  };
}

async function createTurnWithSummary(summaryRaw, { env = {} } = {}) {
  const repo = memRepo();
  const tenant = "T1";
  const deptId = `${tenant}-dep-planting`;
  await repo.put("departments", {
    id: deptId,
    tenant,
    name: "种植管理",
    active: true,
    status: "active",
  });
  const user = {
    id: "u-review-1",
    tenant,
    role: "employee",
    active: true,
    domains: ["种植管理"],
    dept_ids: [deptId],
    unified_capabilities: ["greenhouse.read", "ai.knowledge"],
  };
  const identity = makeSummaryIdentity(summaryRaw);
  const greenhouseReader = createUnifiedGreenhouseReader({ identity, env });
  const externalIdentity = {
    enabled: true,
    userFor: async () => user,
    revalidate: async () => ({ ...user, domains: [...user.domains], unified_capabilities: [...user.unified_capabilities] }),
    authorize: async () => {},
  };
  const ws = createWorkspace({
    repo,
    gateway: fakeGateway(),
    uploadDir: "/home/ubuntu/resume-20261226/work/review-ai-r1/tmp-unused-upload",
    json: () => {},
    readBody: async () => ({}),
    greenhouseReader,
    externalIdentity,
    env,
  });
  const turn = await ws.createTurn(user, {
    request_id: "req-review-" + Math.random().toString(36).slice(2, 10),
    question: "1号棚现在温度多少？",
    domain: "种植管理",
    greenhouse_id: "gh-1",
  });
  const saved = await repo.get("turns", turn.id);
  return { saved, repo, ws, turn };
}

const baseReadings = [
  { metric: "air_temperature", value: 25.5, unit: "°C" },
];

// ── REV-AI-01 真实 workspace 路径：ghContext 丢失 time_quality/collection_invalid/estimated_at ──

test("REV-AI-01a: workspace 真实 createTurn 对 time_quality=0（状态 fresh）不得生成实时措辞", async () => {
  const { saved } = await createTurnWithSummary({
    name: "1号棚",
    readings: baseReadings,
    sampled_at: null, // 无采样时间 → normalize 强制 time_quality=0
    received_at: nowIso(), // 支撑 data_status=fresh 的接收时间
    time_quality: 1,
  });
  assert.equal(saved.greenhouse_context.data_status, "fresh");
  assert.ok(!saved.system_prompt.includes("【用户本次关联了温室实时数据】"), saved.system_prompt);
  assert.ok(!saved.system_prompt.includes("当作现场事实"), saved.system_prompt);
  assert.ok(!saved.system_prompt.includes("本轮温室实时数据可作为"), saved.system_prompt);
  assert.match(saved.system_prompt, /不是实时事实|非实时|不得当作当前现场实时/);
  assert.equal(saved.greenhouse_context.time_quality, 0, "ghContext 必须保留 time_quality");
});

test("REV-AI-01b: workspace 真实 createTurn 对 collection_invalid=true 不得生成实时措辞", async () => {
  const { saved } = await createTurnWithSummary({
    name: "1号棚",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    time_quality: 1,
    collection_invalid: true,
  });
  assert.ok(!saved.system_prompt.includes("【用户本次关联了温室实时数据】"), saved.system_prompt);
  assert.ok(!saved.system_prompt.includes("当作现场事实"), saved.system_prompt);
  assert.match(saved.system_prompt, /不是实时事实|非实时|不得当作当前现场实时/);
  assert.equal(saved.greenhouse_context.collection_invalid, true, "ghContext 必须保留 collection_invalid");
});

test("REV-AI-01c: workspace 真实 createTurn 对含 estimated_at（fresh+time_quality=1）不得生成实时措辞/当前读数", async () => {
  const { saved } = await createTurnWithSummary({
    name: "1号棚",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    estimated_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    time_quality: 1,
    collection_invalid: false,
  });
  assert.equal(saved.greenhouse_context.data_status, "fresh");
  assert.ok(!saved.system_prompt.includes("【用户本次关联了温室实时数据】"), saved.system_prompt);
  assert.ok(!saved.system_prompt.includes("当作现场事实"), saved.system_prompt);
  assert.ok(!saved.system_prompt.includes("当前读数："), saved.system_prompt);
  assert.match(saved.system_prompt, /不是实时事实|非实时|不得当作当前现场实时/);
  assert.ok(saved.greenhouse_context.estimated_at, "ghContext 必须保留 estimated_at 依据");
});

test("REV-AI-01d: fresh+time_quality=1+无异常标记仍保持实时措辞（不误伤）", async () => {
  const { saved } = await createTurnWithSummary({
    name: "1号棚",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    time_quality: 1,
    collection_invalid: false,
  });
  assert.ok(saved.system_prompt.includes("【用户本次关联了温室实时数据】"), saved.system_prompt);
  assert.ok(saved.system_prompt.includes("当作现场事实"), saved.system_prompt);
  assert.equal(saved.greenhouse_context.time_quality, 1);
});

// ── REV-AI-02 prompt 缺字段默认信任 & estimated_at 未纳入非实时判定 ──

test("REV-AI-02a: isTrustedRealtimeContext 对缺失 time_quality 必须 fail-closed", () => {
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh" }), false, "缺时间质量不得默认为可信");
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh", time_quality: null }), false);
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh", time_quality: 0 }), false);
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh", time_quality: 1 }), true);
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh", time_quality: 1, estimated_at: nowIso() }), false);
  assert.equal(isTrustedRealtimeContext({ data_status: "fresh", time_quality: 1, collection_invalid: true }), false);
  const rule = greenhouseRealtimeRule({ data_status: "fresh" });
  assert.ok(!rule.includes("只有服务端标注的本轮温室实时数据可作为"), rule);
  const sec = greenhouseContextSection({ data_status: "fresh", digest: "【1号棚】数据正常" });
  assert.ok(!sec.includes("【用户本次关联了温室实时数据】"), sec);
});

test("REV-AI-02b: fresh+time_quality=1 但 estimated_at 存在，digest 不得称当前读数", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const s = normalizeSummary(
    {
      greenhouse_id: "gh-1",
      greenhouse_name: "1号棚",
      readings: [{ metric: "air_temperature", value: 25.5, unit: "°C" }],
      sampled_at: "2026-11-25T09:59:00Z",
      received_at: "2026-11-25T10:00:00Z",
      estimated_at: "2026-11-25T09:55:00Z",
      time_quality: 1,
    },
    undefined,
    now,
  );
  assert.equal(s.data_status, "fresh");
  assert.equal(s.time_quality, 1);
  assert.equal(s.estimated_at, "2026-11-25T09:55:00.000Z");
  const d = toPromptDigest(s);
  assert.ok(!d.includes("当前读数："), d);
  assert.match(d, /历史\/存疑读数（非实时）|非实时/);
});

// ── REV-AI-03 normalizeSummary/指纹未保留/覆盖可信依据字段 ──

test("REV-AI-03a: normalizeSummary 保留 collection_invalid（readonly 路径也不丢）", () => {
  const flagged = normalizeSummary({
    greenhouse_id: "gh-1",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    time_quality: 1,
    collection_invalid: true,
  });
  assert.equal(flagged.collection_invalid, true);
  const clean = normalizeSummary({
    greenhouse_id: "gh-1",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    time_quality: 1,
  });
  assert.notEqual(clean.collection_invalid, true);
});

test("REV-AI-03b: 预览指纹覆盖 estimated_at/time_quality/collection_invalid", () => {
  const base = {
    sampled_at: "2026-11-25T10:00:00Z",
    received_at: "2026-11-25T10:00:30Z",
    data_status: "fresh",
    time_quality: 1,
    collection_invalid: false,
    estimated_at: null,
    readings: [{ metric: "air_temperature", value: 24.5 }],
  };
  const fp = summaryFingerprint(base);
  assert.notEqual(fp, summaryFingerprint({ ...base, estimated_at: "2026-11-25T09:58:00Z" }));
  assert.notEqual(fp, summaryFingerprint({ ...base, time_quality: 0 }));
  assert.notEqual(fp, summaryFingerprint({ ...base, collection_invalid: true }));
});

// ── REV-AI-04 unified 超时覆盖不完整：alarms/photos/photoFile 仍可挂死 ──

function slowReader() {
  const state = { calls: [] };
  const identity = {
    async read(u, path) {
      state.calls.push(path);
      if (path === "/platform/greenhouses/gh-1/summary") {
        return {
          greenhouse_id: "gh-1",
          name: "1号棚",
          readings: baseReadings,
          sampled_at: nowIso(),
          received_at: nowIso(),
          time_quality: 1,
        };
      }
      await sleep(400); // 模拟上游挂起；修复后应在 80ms 超时前返回 504
      if (path.startsWith("/alarms")) return { items: [] };
      if (path.startsWith("/photo-catalog/")) return { data: "x" };
      if (path.startsWith("/photo-catalog?")) return { items: [{ id: "1", source: "camera" }], total: 1 };
      throw new Error("unexpected " + path);
    },
  };
  const env = { AI_GREENHOUSE_TIMEOUT_MS: "80", GREENHOUSE_PHOTO_SECRET: "test-only-review-secret" };
  const reader = createUnifiedGreenhouseReader({ identity, env });
  return { reader, env, state };
}

const user = { id: "u1", tenant: "T1" };
const withHangGuard = (p) =>
  Promise.race([
    p,
    sleep(250).then(() => {
      throw new Error("__HANG__");
    }),
  ]);

test("REV-AI-04a: unified reader alarms 上游挂起须超时收敛为 504", async () => {
  const { reader } = slowReader();
  await assert.rejects(
    () => withHangGuard(reader.alarms(user, "gh-1")),
    (e) => e.code !== "__HANG__" && (e.status === 504 || e.code === "timeout"),
  );
});

test("REV-AI-04b: unified reader photos 上游挂起须超时收敛为 504", async () => {
  const { reader } = slowReader();
  await assert.rejects(
    () => withHangGuard(reader.photos(user, "gh-1")),
    (e) => e.code !== "__HANG__" && (e.status === 504 || e.code === "timeout"),
  );
});

test("REV-AI-04c: unified reader photoFile 上游挂起须超时收敛为 504", async () => {
  const { reader, env } = slowReader();
  const token = signPhotoToken(
    { photoId: "camera:1", greenhouseId: "gh-1", size: "full", tenant: user.tenant },
    env,
  );
  await assert.rejects(
    () => withHangGuard(reader.photoFile(user, token)),
    (e) => e.code !== "__HANG__" && (e.status === 504 || e.code === "timeout"),
  );
});

// ── REV-AI-05 批量单项失败但单棚回退成功时，状态口径不得误报 ──

test("REV-AI-05: 批量单项失败但回退成功 → meta.degraded 不含已恢复棚且 fallback trace 不标 partial", async () => {
  const identity = {
    async read(u, path) {
      if (path === "/platform/greenhouses") {
        return {
          items: [
            { id: "gh-1", name: "棚1" },
            { id: "gh-2", name: "棚2" },
          ],
          scope_complete: true,
        };
      }
      if (path.startsWith("/platform/greenhouses/summaries")) {
        return {
          items: [
            {
              greenhouse_id: "gh-1",
              status: 200,
              summary: {
                greenhouse_id: "gh-1",
                name: "棚1",
                readings: baseReadings,
                sampled_at: nowIso(),
                received_at: nowIso(),
                time_quality: 1,
              },
            },
            { greenhouse_id: "gh-2", status: 404, detail: "批量单项暂时失败", summary: null },
          ],
        };
      }
      if (path === "/platform/greenhouses/gh-2/summary") {
        return {
          greenhouse_id: "gh-2",
          name: "棚2",
          readings: baseReadings,
          sampled_at: nowIso(),
          received_at: nowIso(),
          time_quality: 1,
        };
      }
      throw new Error("unexpected " + path);
    },
  };
  const reader = createUnifiedGreenhouseReader({ identity });
  const r = await reader.list(user);
  assert.equal(r.items.find((i) => i.id === "gh-2").summary_status, 200);
  assert.ok(!r.meta.degraded.includes("gh-2"), `已恢复的棚不应留在 degraded: ${JSON.stringify(r.meta.degraded)}`);
  const fallbackSeg = r.meta.trace.segments.find((s) => s.name === "fallback_summary");
  assert.equal(fallbackSeg.status, "ok", `fallback 全部成功应标 ok，实际=${fallbackSeg.status}`);
});

// ── REV-AI-06 turn trace 汇总口径边界 ──

test("REV-AI-06: aggregateTurnTrace 无候选/失败候选仍输出 trace 且数值有限", () => {
  const t = aggregateTurnTrace({
    created_at: new Date(Date.now() - 200).toISOString(),
    greenhouse_context: { context_ms: 10 },
    candidates: [{ status: "failed", latency_ms: undefined }],
    judge: { status: "unavailable" },
  });
  assert.equal(t.context_ms, 10);
  assert.equal(t.model_ms, 0);
  assert.equal(t.judge_ms, 0);
  assert.ok(Number.isFinite(t.total_ms) && t.total_ms >= 0);
  assert.equal(t.basis, "server_stage_timings_not_browser");
});

test("REV-AI-06b: workspace 真实生成失败轮次也必须落库 trace（不能只成功路径有）", async () => {
  const { ws, repo, turn } = await createTurnWithSummary({
    name: "1号棚",
    readings: baseReadings,
    sampled_at: nowIso(),
    received_at: nowIso(),
    time_quality: 1,
  });
  await ws.tick("generate");
  const saved = await repo.get("turns", turn.id);
  assert.equal(saved.status, "failed");
  assert.ok(saved.trace, "失败轮次缺少 trace");
  assert.equal(saved.trace.basis, "server_stage_timings_not_browser");
  assert.ok(Number.isFinite(saved.trace.total_ms) && saved.trace.total_ms >= 0);
  assert.equal(saved.trace.model_ms, 0);
});
