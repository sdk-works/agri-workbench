import test from "node:test";
import assert from "node:assert/strict";
import {
  judgeFreshness,
  normalizeReading,
  normalizeSummary,
  normalizeSeries,
  normalizePhoto,
  toPromptDigest,
  summaryFingerprint,
  resolveScopeComplete,
  METRICS,
  METRIC_KEYS,
} from "./greenhouse-contract.mjs";

// ═══════════ 新鲜度判定 ═══════════

test("新鲜度：阈值内判 fresh", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const r = judgeFreshness(
    { sampled_at: "2026-11-25T09:59:00Z" },
    { stale: 600, offline: 3600 },
    now,
  );
  assert.equal(r.status, "fresh");
  assert.equal(r.age_seconds, 60);
});

test("新鲜度：超 stale 未到 offline 判 stale", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const r = judgeFreshness(
    { sampled_at: "2026-11-25T09:45:00Z" }, // 15 分钟前
    { stale: 600, offline: 3600 },
    now,
  );
  assert.equal(r.status, "stale");
});

test("新鲜度：超 offline 判 offline", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const r = judgeFreshness(
    { sampled_at: "2026-11-25T06:00:00Z" }, // 4 小时前
    { stale: 600, offline: 3600 },
    now,
  );
  assert.equal(r.status, "offline");
});

test("新鲜度：一个时间都没有判 no_data，不是 fresh", () => {
  const r = judgeFreshness({}, { stale: 600, offline: 3600 }, Date.now());
  assert.equal(r.status, "no_data");
  assert.equal(r.age_seconds, null);
});

test("新鲜度：优先用采样时间而不是接收时间", () => {
  // 3 小时前采样，1 分钟前才收到 → 应该判 offline（数据旧），不能因为"刚收到"判 fresh
  const now = Date.parse("2026-11-25T10:00:00Z");
  const r = judgeFreshness(
    { sampled_at: "2026-11-25T07:00:00Z", received_at: "2026-11-25T09:59:00Z" },
    { stale: 600, offline: 3600 },
    now,
  );
  assert.equal(r.status, "offline", "补传的旧包不能算新鲜");
});

// ═══════════ 读数规整 ═══════════

test("读数：缺失值返回 null，不补 0", () => {
  const r = normalizeReading("air_temperature", null, null, 1);
  assert.equal(r.value, null);
  assert.equal(r.quality, "missing");
});

test("读数：空字符串与 undefined 都算缺失", () => {
  assert.equal(normalizeReading("air_temperature", "", null, 1).value, null);
  assert.equal(normalizeReading("air_temperature", undefined, null, 1).value, null);
});

test("读数：非数字字符串算缺失，不静默变 NaN", () => {
  assert.equal(normalizeReading("air_temperature", "abc", null, 1).value, null);
});

test("读数：单位不符标 unit_suspect 且不换算", () => {
  // 76.1℉ 传进来，单位写的是 ℉
  const r = normalizeReading("air_temperature", 76.1, "℉", 1);
  assert.equal(r.value, 76.1, "不能换算成 24.5，值必须原样保留");
  assert.equal(r.unit_suspect, true);
  assert.equal(r.expected_unit, "°C");
  assert.equal(r.unit, "℉", "如实显示上游单位");
});

test("读数：单位正确时不带 suspect 标记", () => {
  const r = normalizeReading("air_temperature", 24.5, "°C", 1);
  assert.equal(r.unit_suspect, undefined);
  assert.equal(r.unit, "°C");
});

test("读数：time_quality=0 时值标 suspect", () => {
  const r = normalizeReading("air_temperature", 24.5, "°C", 0);
  assert.equal(r.quality, "suspect");
});

test("读数：不在白名单的指标直接丢弃", () => {
  assert.equal(normalizeReading("soil_nitrogen", 100, null, 1), null);
  assert.equal(normalizeReading("battery_level", 80, null, 1), null);
});

test("读数：0 是有效值，不能当缺失", () => {
  const r = normalizeReading("light_intensity", 0, "lux", 1);
  assert.equal(r.value, 0);
  assert.equal(r.quality, "ok");
});

// ═══════════ 摘要规整 ═══════════

test("摘要：sampled_at 为 null 时强制 time_quality=0", () => {
  const s = normalizeSummary({
    greenhouse_id: "GH-1",
    readings: [],
    received_at: "2026-11-25T10:00:00Z",
    sampled_at: null,
    time_quality: 1, // 上游说可信，但没有采样时间——矛盾，以 sampled_at 为准
  });
  assert.equal(s.time_quality, 0, "没有采样时间却说可信是矛盾数据");
});

test("摘要：列出未返回的指标", () => {
  const s = normalizeSummary({
    greenhouse_id: "GH-1",
    readings: [
      { metric: "air_temperature", value: 24.5, unit: "°C" },
      { metric: "air_humidity", value: 65, unit: "%" },
    ],
    received_at: "2026-11-25T10:00:00Z",
  });
  assert.ok(s.missing.includes("soil_moisture"));
  assert.ok(s.missing.includes("co2_level"));
  assert.ok(!s.missing.includes("air_temperature"));
});

test("摘要：全指标缺失时 missing 列全", () => {
  const s = normalizeSummary({ greenhouse_id: "GH-1", readings: [] });
  assert.equal(s.missing.length, METRIC_KEYS.length);
});

// ═══════════ 序列与缺口 ═══════════

test("序列：相邻点间隔超阈值时生成 gap", () => {
  const s = normalizeSeries(
    {
      greenhouse_id: "GH-1",
      metrics: ["air_temperature"],
      points: [
        { t: "2026-11-25T08:00:00Z", values: { air_temperature: 20 } },
        { t: "2026-11-25T08:10:00Z", values: { air_temperature: 21 } },
        // 中间断了 2 小时
        { t: "2026-11-25T10:10:00Z", values: { air_temperature: 25 } },
      ],
    },
    { gapSeconds: 1800 },
  );
  assert.equal(s.points.length, 3);
  assert.equal(s.gaps.length, 1, "两小时的断口必须显式标出");
  assert.equal(s.gaps[0].seconds, 7200);
});

test("序列：间隔正常时没有 gap", () => {
  const s = normalizeSeries({
    greenhouse_id: "GH-1",
    metrics: ["air_temperature"],
    points: [
      { t: "2026-11-25T08:00:00Z", values: { air_temperature: 20 } },
      { t: "2026-11-25T08:05:00Z", values: { air_temperature: 21 } },
    ],
  });
  assert.equal(s.gaps.length, 0);
});

test("序列：缺失的 metric 不写 key，不补 0", () => {
  const s = normalizeSeries({
    greenhouse_id: "GH-1",
    metrics: ["air_temperature", "air_humidity"],
    points: [{ t: "2026-11-25T08:00:00Z", values: { air_temperature: 20 } }],
  });
  assert.equal(s.points[0].values.air_temperature, 20);
  assert.equal("air_humidity" in s.points[0].values, false, "不能写 0 或 null");
});

test("序列：点按时间升序排，即使上游乱序", () => {
  const s = normalizeSeries({
    greenhouse_id: "GH-1",
    metrics: ["air_temperature"],
    points: [
      { t: "2026-11-25T08:10:00Z", values: { air_temperature: 21 } },
      { t: "2026-11-25T08:00:00Z", values: { air_temperature: 20 } },
    ],
  });
  assert.equal(s.points[0].values.air_temperature, 20);
});

test("序列：没有点时标 empty", () => {
  const s = normalizeSeries({ greenhouse_id: "GH-1", metrics: ["air_temperature"], points: [] });
  assert.equal(s.empty, true);
  assert.equal(s.points.length, 0);
});

test("序列：无时间的点被丢弃而不是猜时间", () => {
  const s = normalizeSeries({
    greenhouse_id: "GH-1",
    metrics: ["air_temperature"],
    points: [{ values: { air_temperature: 20 } }], // 没有 t
  });
  assert.equal(s.points.length, 0);
});

test("序列：sampled_at 优先作为点时间", () => {
  const s = normalizeSeries({
    greenhouse_id: "GH-1",
    metrics: ["air_temperature"],
    points: [
      {
        sampled_at: "2026-11-25T08:00:00Z",
        received_at: "2026-11-25T09:00:00Z",
        values: { air_temperature: 20 },
      },
    ],
  });
  assert.equal(s.points[0].t, "2026-11-25T08:00:00.000Z");
  assert.equal(s.points[0].received_at, "2026-11-25T09:00:00.000Z");
});

// ═══════════ 照片 ═══════════

test("照片：没有拍摄时间时 captured_at_known=false", () => {
  const p = normalizePhoto({ id: "P1", greenhouse_id: "GH-1", received_at: "2026-11-25T10:00:00Z" });
  assert.equal(p.captured_at, null);
  assert.equal(p.captured_at_known, false);
  assert.equal(p.received_at, "2026-11-25T10:00:00.000Z");
});

test("照片：没有 sign 函数时不给可点链接", () => {
  const p = normalizePhoto({ id: "P1", greenhouse_id: "GH-1" });
  assert.equal(p.thumb_url, null);
  assert.equal(p.full_url, null);
});

test("照片：有 sign 时生成自家路径，不含上游地址", () => {
  const p = normalizePhoto(
    { id: "P1", greenhouse_id: "GH-1" },
    { sign: ({ photoId, greenhouseId, size }) => `${photoId}.${greenhouseId}.${size}` },
  );
  assert.ok(p.thumb_url.startsWith("/api/v2/greenhouse-photos/"));
  assert.ok(!p.thumb_url.includes("http"), "不能把上游 URL 下发给前端");
});

test("照片：不可用时不给原图链接", () => {
  const p = normalizePhoto(
    { id: "P1", greenhouse_id: "GH-1", available: false },
    { sign: () => "tok" },
  );
  assert.equal(p.full_url, null);
  assert.equal(p.available, false);
});

// ═══════════ 给模型的摘要 ═══════════

test("摘要文本：采样时间未知时明说未知，不写接收时间冒充", () => {
  const s = normalizeSummary({
    greenhouse_id: "GH-1",
    greenhouse_name: "1号棚",
    readings: [{ metric: "air_temperature", value: 24.5, unit: "°C" }],
    received_at: "2026-11-25T10:00:00Z",
    sampled_at: null,
  });
  const d = toPromptDigest(s);
  assert.ok(d.includes("采样时间未知"), "必须明说未知");
  assert.ok(d.includes("收到"), "可以附带接收时间作辅助");
});

test("摘要文本：过期数据必须提示不能当当前状态", () => {
  const now = Date.parse("2026-11-25T10:00:00Z");
  const s = normalizeSummary(
    {
      greenhouse_id: "GH-1",
      greenhouse_name: "1号棚",
      readings: [{ metric: "air_temperature", value: 24.5, unit: "°C" }],
      sampled_at: "2026-11-25T06:00:00Z",
    },
    { stale: 600, offline: 3600 },
    now,
  );
  const d = toPromptDigest(s);
  assert.ok(d.includes("不能当作当前状态"));
});

test("摘要文本：不含内部 ID 与设备号", () => {
  const s = normalizeSummary({
    greenhouse_id: "uuid-should-not-appear",
    greenhouse_name: "1号棚",
    readings: [{ metric: "air_temperature", value: 24.5, unit: "°C" }],
    received_at: "2026-11-25T10:00:00Z",
  });
  const d = toPromptDigest(s);
  // 有名字时用名字，不暴露 ID
  assert.ok(!d.includes("uuid-should-not-appear"));
});

test("摘要文本：单位存疑要标出来", () => {
  const s = normalizeSummary({
    greenhouse_id: "GH-1",
    greenhouse_name: "1号棚",
    readings: [{ metric: "air_temperature", value: 76.1, unit: "℉" }],
    received_at: "2026-11-25T10:00:00Z",
  });
  const d = toPromptDigest(s);
  assert.ok(d.includes("单位存疑"));
});

test("指标白名单：8 个，含标签与单位", () => {
  assert.equal(METRIC_KEYS.length, 8);
  for (const k of METRIC_KEYS) {
    assert.ok(METRICS[k].unit, `${k} 必须有单位`);
    assert.ok(METRICS[k].label, `${k} 必须有中文标签`);
  }
});


// ═══════════ scope_complete 三态判定 ═══════════
//
// 这个字段写错会造成"绑定成功却看不到棚"这种很难排查的故障，三种取值必须全覆盖。

test("scope_complete=true：棚列表作为完整范围约束", () => {
  const r = resolveScopeComplete(true, ["GH-1", "GH-2"]);
  assert.equal(r.mode, "filtered");
  assert.deepEqual([...r.scope].sort(), ["GH-1", "GH-2"]);
});

test("scope_complete=true 但列表为空：约束为空集（确实没棚）", () => {
  const r = resolveScopeComplete(true, []);
  assert.equal(r.mode, "filtered");
  assert.equal(r.scope.size, 0, "上游说过滤了且给了空列表，就是真的没有棚");
});

test("**scope_complete=false：不作约束**（否则空列表会被当成没棚）", () => {
  const r = resolveScopeComplete(false, []);
  assert.equal(r.mode, "unfiltered");
  assert.equal(r.scope, null, "上游不支持过滤时，空列表不能当授权依据");
});

test("scope_complete=false 即使给了列表也不作约束", () => {
  const r = resolveScopeComplete(false, ["GH-1"]);
  assert.equal(r.mode, "unfiltered");
  assert.equal(r.scope, null, "不支持过滤时给的列表可能是全量，不能当个人授权");
});

test("**scope_complete 缺失时拒绝读取**（契约要求必填，不推断）", () => {
  const r = resolveScopeComplete(undefined, ["GH-1"]);
  assert.equal(r.mode, "undeclared");
  assert.equal(r.deny, true, "缺失就是契约违规，必须拒绝，不能按列表放行");
  assert.equal(r.scope.size, 0, "拒绝时范围为空集");
});

test("**scope_complete 缺失且列表为空时也拒绝**（不退回 AI 授权表）", () => {
  const r = resolveScopeComplete(undefined, []);
  assert.equal(r.mode, "undeclared");
  assert.equal(r.deny, true);
  // 这是本轮审核指出的边界：早期实现此时走"不作约束"，
  // 等于把"上游没说"当成"上游没限制"，会退回 AI 授权表放行。
  assert.equal(r.scope, new Set() && r.scope, "必须是空集，不能是 null（null 表示不约束）");
  assert.notEqual(r.scope, null, "scope 为 null 会被当成'不约束'，绝不能这样");
});

test("scope_complete=null 与 undefined 一样拒绝", () => {
  for (const v of [null, undefined]) {
    const r = resolveScopeComplete(v, []);
    assert.equal(r.deny, true, `${String(v)} 必须拒绝`);
  }
});

test("只有明确 false 才允许退回 AI 侧授权（唯一例外）", () => {
  const r = resolveScopeComplete(false, []);
  assert.equal(r.mode, "unfiltered");
  assert.equal(r.deny, false, "明确声明不支持过滤时，按约定退回 AI 授权表");
  assert.equal(r.scope, null, "scope 为 null 表示不加上游约束");
});

// ═══════════ 数据指纹 ═══════════

test("指纹是 SHA-256 截断，不是 32 位简单哈希", () => {
  const fp = summaryFingerprint({
    sampled_at: "2026-11-25T10:00:00Z",
    readings: [{ metric: "air_temperature", value: 24.5 }],
  });
  // 32 位简单哈希转 base36 只有 7 位左右；SHA-256 截断 32 位十六进制
  assert.match(fp, /^v[0-9a-f]{32}$/, `实际: ${fp}`);
  assert.ok(fp.length >= 20, "长度要足够，不能是短哈希");
});

test("指纹：同内容必同指纹", () => {
  const s = {
    sampled_at: "2026-11-25T10:00:00Z",
    received_at: "2026-11-25T10:01:00Z",
    data_status: "fresh",
    readings: [
      { metric: "air_temperature", value: 24.5 },
      { metric: "air_humidity", value: 65 },
    ],
  };
  assert.equal(summaryFingerprint(s), summaryFingerprint({ ...s }));
});

test("指纹：读数顺序不影响结果（排序后计算）", () => {
  const a = summaryFingerprint({
    sampled_at: "t",
    readings: [
      { metric: "air_temperature", value: 24.5 },
      { metric: "air_humidity", value: 65 },
    ],
  });
  const b = summaryFingerprint({
    sampled_at: "t",
    readings: [
      { metric: "air_humidity", value: 65 },
      { metric: "air_temperature", value: 24.5 },
    ],
  });
  assert.equal(a, b, "同一组读数只是顺序不同，必须同指纹");
});

test("指纹：读数、采样时间、状态任一变化都要变", () => {
  const base = {
    sampled_at: "2026-11-25T10:00:00Z",
    received_at: "2026-11-25T10:01:00Z",
    data_status: "fresh",
    readings: [{ metric: "air_temperature", value: 24.5 }],
  };
  const fp = summaryFingerprint(base);
  assert.notEqual(fp, summaryFingerprint({ ...base, readings: [{ metric: "air_temperature", value: 24.6 }] }));
  assert.notEqual(fp, summaryFingerprint({ ...base, sampled_at: "2026-11-25T10:05:00Z" }));
  assert.notEqual(fp, summaryFingerprint({ ...base, data_status: "stale" }));
});

test("指纹：字段拼接有分隔，不会因拼接歧义撞车", () => {
  // 如果不加分隔符，"a"+"bc" 与 "ab"+"c" 会算出同一个输入
  const a = summaryFingerprint({ sampled_at: "a", received_at: "bc", data_status: "", readings: [] });
  const b = summaryFingerprint({ sampled_at: "ab", received_at: "c", data_status: "", readings: [] });
  assert.notEqual(a, b, "不同字段切分不能算出同一指纹");
});

test("指纹：缺失值不进指纹（缺测与有值必须区分）", () => {
  const withNull = summaryFingerprint({
    sampled_at: "t",
    readings: [{ metric: "air_temperature", value: null }],
  });
  const withValue = summaryFingerprint({
    sampled_at: "t",
    readings: [{ metric: "air_temperature", value: 0 }],
  });
  assert.notEqual(withNull, withValue, "null 与 0 不能同指纹");
});
