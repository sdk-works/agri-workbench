// 阶段C：unified-greenhouse.mjs list() 有界并发/批量优先/降级容错 测试
// 运行：node --test tests/ai/unified-greenhouse.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnifiedGreenhouseReader } from '../server/unified-greenhouse.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function ghItems(n) {
  return Array.from({length: n}, (_, i) => ({id: `gh-${i + 1}`, name: `棚${i + 1}`, crop: '番茄'}));
}

function fakeUser(tenant = 'company:A') {
  return {id: 'u1', tenant, token: 'tok'};
}

// 身份替身：记录上游调用次数与并发峰值；延迟模拟已明确标注为"模拟"。
function makeIdentity({items, latencyMs = 30, failBatch = false, failIds = [], batchUnavailable = false}) {
  const state = {batch_calls: 0, summary_calls: 0, max_inflight: 0, inflight: 0, calls: []};
  const read = async (u, path) => {
    state.calls.push(path);
    if (path === '/platform/greenhouses') {
      return {items: items, scope_complete: true};
    }
    if (path.startsWith('/platform/greenhouses/summaries')) {
      state.batch_calls++;
      if (batchUnavailable || failBatch) throw Object.assign(new Error('批量接口不可用'), {status: 404});
      const ids = new URLSearchParams(path.split('?')[1]).get('ids').split(',');
      return {items: ids.map(id => failIds.includes(id)
        ? {greenhouse_id: id, status: 404, detail: '棚区不存在或未授权', summary: null}
        : {greenhouse_id: id, status: 200,
           summary: {greenhouse_id: id, name: `棚${id.slice(3)}`, readings: [
             {metric: 'air_temperature', value: 25.5, unit: '°C'}],
             sampled_at: new Date().toISOString(), received_at: new Date().toISOString(),
             time_quality: 1, source_note: '仅代表该棚最新一条上报', collection_invalid: false}})};
    }
    const m = path.match(/^\/platform\/greenhouses\/([^/]+)\/summary/);
    if (m) {
      state.summary_calls++;
      state.inflight++;
      state.max_inflight = Math.max(state.max_inflight, state.inflight);
      await sleep(latencyMs); // 模拟延时（非公网性能）
      state.inflight--;
      const id = decodeURIComponent(m[1]);
      if (failIds.includes(id)) throw Object.assign(new Error('上游404'), {status: 404});
      return {greenhouse_id: id, name: `棚${id.slice(3)}`, readings: [
        {metric: 'air_temperature', value: 25.5, unit: '°C'}],
        sampled_at: new Date().toISOString(), received_at: new Date().toISOString(),
        time_quality: 1, source_note: '仅代表该棚最新一条上报', collection_invalid: false};
    }
    throw new Error('unexpected path: ' + path);
  };
  return {read, state};
}

test('C1: withLatest=false 只返回轻量列表，不请求任何摘要', async () => {
  const identity = makeIdentity({items: ghItems(5)});
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser(), {withLatest: false});
  assert.equal(r.items.length, 5);
  assert.equal(identity.state.batch_calls, 0);
  assert.equal(identity.state.summary_calls, 0);
  assert.equal(r.meta.mode, 'light');
  assert.ok(r.meta.request_id);
});

test('C2: 批量摘要接口可用时单次上游调用完成全部摘要', async () => {
  const identity = makeIdentity({items: ghItems(10)});
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  assert.equal(identity.state.batch_calls, 1);
  assert.equal(identity.state.summary_calls, 0);
  assert.equal(r.meta.mode, 'batch');
  // 退回修正口径：列表 1 次 + 批量摘要 1 次 = 2（旧口径漏计批量那次）
  assert.equal(r.meta.upstream_calls, 2);
  for (const it of r.items) {
    assert.equal(it.summary_status, 200);
    assert.ok(it.summary && it.summary.greenhouse_name);
  }
  assert.deepEqual(r.meta.degraded, []);
});

test('C3: 批量不可用时回退有界并发（并发峰值<=上限，单棚失败不拖垮列表）', async () => {
  const identity = makeIdentity({items: ghItems(12), batchUnavailable: true,
    latencyMs: 20, failIds: ['gh-7']}); // 模拟延时20ms
  const reader = createUnifiedGreenhouseReader({identity, env: {GREENHOUSE_SUMMARY_CONCURRENCY: 4}});
  const r = await reader.list(fakeUser());
  assert.ok(identity.state.max_inflight <= 4, `并发峰值 ${identity.state.max_inflight} > 4`);
  assert.equal(identity.state.summary_calls, 12);
  assert.equal(r.meta.mode, 'fallback');
  const bad = r.items.find(i => i.id === 'gh-7');
  const good = r.items.find(i => i.id === 'gh-1');
  assert.equal(bad.summary, null);
  assert.equal(bad.summary_status, 404);
  assert.ok(bad.summary_error);
  assert.equal(good.summary_status, 200);
  assert.ok(Array.isArray(r.meta.degraded) && r.meta.degraded.includes('gh-7'));
});

test('C4: 批量单项404 标记 degraded，其余照常', async () => {
  const identity = makeIdentity({items: ghItems(3), failIds: ['gh-2']});
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  const bad = r.items.find(i => i.id === 'gh-2');
  assert.equal(bad.summary, null);
  assert.equal(bad.summary_status, 404);
  assert.equal(r.items.find(i => i.id === 'gh-1').summary_status, 200);
  assert.equal(r.items.find(i => i.id === 'gh-3').summary_status, 200);
});

test('C5: 无跨用户缓存——不同用户两次调用都真实回源', async () => {
  const identity = makeIdentity({items: ghItems(2)});
  const reader = createUnifiedGreenhouseReader({identity});
  await reader.list(fakeUser('company:A'));
  await reader.list(fakeUser('company:B'));
  assert.equal(identity.state.batch_calls, 2, '第二次调用必须重新回源（不得跨公司复用响应）');
});

// ── 退回补齐：批量逐项身份一致性 + upstream_calls 口径 ──────────────

test('C7: 批量摘要外层棚ID与摘要内棚ID不一致 → 该项降级不进结果', async () => {
  const identity = makeIdentity({items: ghItems(3)});
  // 篡改批量响应：gh-2 的摘要内部声称自己是 gh-3（上游拼接错误场景）。
  // 同时让 gh-2 的单棚回退也失败，确保错挂数据没有任何路径进入结果集。
  const origRead = identity.read;
  identity.read = async (u, path) => {
    if (path.startsWith('/platform/greenhouses/summaries')) {
      const res = await origRead(u, path);
      const entry2 = res.items.find(e => e.greenhouse_id === 'gh-2');
      entry2.summary.greenhouse_id = 'gh-3'; // 身份错挂
      return res;
    }
    if (/^\/platform\/greenhouses\/gh-2\/summary/.test(path)) {
      throw Object.assign(new Error('单棚也不可用'), {status: 500});
    }
    return origRead(u, path);
  };
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  const bad = r.items.find(i => i.id === 'gh-2');
  assert.equal(bad.summary, null, '身份不一致的摘要不得进入结果集');
  assert.ok((bad.summary_error || '').includes('身份不一致'), bad.summary_error);
  assert.equal(r.items.find(i => i.id === 'gh-1').summary_status, 200, '其余棚不受影响');
  assert.equal(r.items.find(i => i.id === 'gh-3').summary_status, 200);
});

test('C8: 批量返回未请求的棚区 → 丢弃且不进结果集', async () => {
  const identity = makeIdentity({items: ghItems(2)});
  const origRead = identity.read;
  identity.read = async (u, path) => {
    const res = await origRead(u, path);
    if (path.startsWith('/platform/greenhouses/summaries')) {
      res.items.push({greenhouse_id: 'gh-999', status: 200,
        summary: {greenhouse_id: 'gh-999', name: '越界棚', readings: []}});
    }
    return res;
  };
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  assert.equal(r.items.length, 2, '越界项不得混入列表');
  assert.ok(r.items.every(i => i.id !== 'gh-999'));
  const degradedDetail = r.meta.degraded;
  assert.ok(Array.isArray(degradedDetail));
});

test('C9: 身份不一致项经单棚回退路径重试（单棚接口有同等校验）', async () => {
  const identity = makeIdentity({items: ghItems(1)});
  let batchServed = false;
  const origRead = identity.read;
  identity.read = async (u, path) => {
    if (path.startsWith('/platform/greenhouses/summaries') && !batchServed) {
      batchServed = true;
      const res = await origRead(u, path);
      res.items[0].summary.greenhouse_id = 'gh-other'; // 批量身份错挂
      return res;
    }
    return origRead(u, path);
  };
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  // 回退单棚路径返回正确的 greenhouse_id → 恢复成功
  assert.equal(r.items[0].summary_status, 200, '单棚回退应有第二次机会');
  assert.equal(r.items[0].summary.greenhouse_id, 'gh-1');
});

test('C10: upstream_calls 统计口径 = 列表 + 批量 + 回退单棚数', async () => {
  const identity = makeIdentity({items: ghItems(5), failIds: ['gh-5']});
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  // batch 有响应但 gh-5 缺失 → 回退 1 次单棚；1(list)+1(batch)+1(fallback)=3
  assert.equal(identity.state.batch_calls, 1);
  assert.equal(identity.state.summary_calls, 1);
  assert.equal(r.meta.upstream_calls, 3, `upstream_calls=${r.meta.upstream_calls}`);
  assert.equal(r.meta.mode, 'batch+fallback');
});

// ── §C.6 固定测试集：上下文/错误处理（stub 管线级） ──────────────────

test('C11: 集中补传——采样陈旧但刚接收，digest 不得冒充实时', async () => {
  const { normalizeSummary, toPromptDigest } = await import(
    '../server/greenhouse-contract.mjs');
  const now = Date.now();
  const s = normalizeSummary({
    greenhouse_id: 'gh-1', greenhouse_name: '1号棚',
    readings: [{metric: 'air_temperature', value: 25.5, unit: '°C'}],
    sampled_at: new Date(now - 6 * 3600 * 1000).toISOString(), // 6h 前采样
    received_at: new Date(now).toISOString(),                   // 刚接收（补传）
    time_quality: 1,
  });
  assert.ok(['stale', 'offline'].includes(s.data_status), `data_status=${s.data_status}`);
  const digest = toPromptDigest(s);
  assert.ok(digest.includes('不能当作当前状态'), digest);
  assert.ok(digest.includes('时间依据'), digest);
});

test('C12: 时间质量不可信（time_quality=0）→ digest 显式标注补传风险', async () => {
  const { normalizeSummary, toPromptDigest } = await import(
    '../server/greenhouse-contract.mjs');
  const s = normalizeSummary({
    greenhouse_id: 'gh-1', greenhouse_name: '1号棚',
    readings: [{metric: 'air_temperature', value: 25.5, unit: '°C'}],
    sampled_at: new Date().toISOString(), received_at: new Date().toISOString(),
    time_quality: 0,
  });
  const digest = toPromptDigest(s);
  assert.ok(digest.includes('时间依据：不可信'), digest);
  assert.ok(digest.includes('不代表设备当前实时状态'), digest);
  assert.ok(digest.includes('读数存疑'), '逐项读数必须标注存疑');
});

test('C13: 缺数据——无读数 → no_data + missing 全集，缺值不补 0', async () => {
  const { normalizeSummary, toPromptDigest, METRIC_KEYS } = await import(
    '../server/greenhouse-contract.mjs');
  const s = normalizeSummary({greenhouse_id: 'gh-1', greenhouse_name: '空棚', readings: []});
  assert.equal(s.data_status, 'no_data');
  assert.equal(s.readings.length, 0);
  assert.deepEqual([...s.missing].sort(), [...METRIC_KEYS].sort(), '全部指标必须列入 missing');
  const digest = toPromptDigest(s);
  assert.ok(digest.includes('无数据'), digest);
});

test('C14: 无效通道——白名单外指标丢弃，不出现在读数中', async () => {
  const { normalizeSummary } = await import('../server/greenhouse-contract.mjs');
  const s = normalizeSummary({
    greenhouse_id: 'gh-1',
    readings: [{metric: 'soil_nitrogen', value: 42, unit: 'mg/kg'},  // 契约外通道
               {metric: 'air_temperature', value: 25.5, unit: '°C'}],
    sampled_at: new Date().toISOString(), received_at: new Date().toISOString(),
    time_quality: 1,
  });
  assert.ok(!s.readings.some(r => r.metric === 'soil_nitrogen'), '白名单外指标必须丢弃');
  assert.equal(s.readings.length, 1);
});

test('C15: 无权限——scope_complete 未声明 → 拒绝读取，不推断放行', async () => {
  const { resolveScopeComplete } = await import('../server/greenhouse-contract.mjs');
  const r1 = resolveScopeComplete(undefined, ['gh-1']);
  assert.equal(r1.deny, true);
  assert.equal(r1.mode, 'undeclared');
  const r2 = resolveScopeComplete(true, ['gh-1']);
  assert.equal(r2.deny, false);
  assert.equal(r2.mode, 'filtered');
});

test('C16: 上游超时/异常 → 单棚失败降级，整列表存活', async () => {
  const identity = makeIdentity({items: ghItems(3), batchUnavailable: true});
  const origRead = identity.read;
  identity.read = async (u, path) => {
    const m = path.match(/^\/platform\/greenhouses\/([^/]+)\/summary/);
    if (m && decodeURIComponent(m[1]) === 'gh-2') {
      throw Object.assign(new Error('upstream timeout'), {status: 504});
    }
    return origRead(u, path);
  };
  const reader = createUnifiedGreenhouseReader({identity});
  const r = await reader.list(fakeUser());
  const bad = r.items.find(i => i.id === 'gh-2');
  assert.equal(bad.summary, null);
  assert.equal(bad.summary_status, 504);
  assert.equal(r.items.find(i => i.id === 'gh-1').summary_status, 200);
  assert.equal(r.items.find(i => i.id === 'gh-3').summary_status, 200);
});

test('C6: 回退有界并发耗时显著低于串行（1/10/50 棚基准，模拟延时50ms）', async () => {
  const results = {};
  for (const n of [1, 10, 50]) {
    const identity = makeIdentity({items: ghItems(n), batchUnavailable: true, latencyMs: 50});
    const reader = createUnifiedGreenhouseReader({identity, env: {GREENHOUSE_SUMMARY_CONCURRENCY: 4}});
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await reader.list(fakeUser(), {withLatest: true});
      runs.push(Date.now() - t0);
    }
    runs.sort((a, b) => a - b);
    const serial_estimate = n * 50; // 修复前串行 for-await 的期望耗时
    results[n] = {p50_ms: runs[1], p95_ms: runs[2] ?? runs[1], upstream_summary_calls: identity.state.summary_calls,
      max_inflight: identity.state.max_inflight, serial_estimate_ms: serial_estimate,
      note: '模拟延时50ms/次，仅验证并发结构，不代表公网性能'};
    if (n >= 4) {
      assert.ok(runs[1] < serial_estimate * 0.8, `${n}棚 p50=${runs[1]}ms 未明显快于串行估计 ${serial_estimate}ms`);
    }
    assert.ok(identity.state.max_inflight <= 4);
  }
  console.log(JSON.stringify({bench: results}));
});
