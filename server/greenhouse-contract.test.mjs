import test from "node:test";
import assert from "node:assert/strict";
import {
  judgeFreshness,
  normalizeReading,
  normalizeSummary,
  normalizeSeries,
  normalizePhoto,
  toPromptDigest,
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
