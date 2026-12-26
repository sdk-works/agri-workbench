/**
 * 温室只读输出契约：把上游的原始响应，规整成 AI 侧可以放心展示/引用的形状。
 *
 * 这一层的职责不是"把数据变得好看"，而是**保证不撒谎**：
 *   · 缺失就是缺失，不补 0、不插值；
 *   · 采样时间不知道就说不知道，不拿接收时间顶替；
 *   · 单位不对就标出来，不静默换算；
 *   · 数据过期就说过期，不显示成"当前"。
 *
 * 所有函数都是纯函数，便于单测；没有网络调用，没有数据库访问。
 */

import { createHash } from "node:crypto";

/** 指标白名单。与 integration/字段映射表.md 保持一致。 */
export const METRICS = {
  air_temperature: { unit: "°C", label: "空气温度" },
  air_humidity: { unit: "%", label: "空气湿度" },
  soil_moisture: { unit: "%", label: "基质含水率" },
  soil_temperature: { unit: "°C", label: "基质温度" },
  soil_ec: { unit: "mS/cm", label: "基质 EC" },
  soil_ph: { unit: "pH", label: "基质 pH" },
  light_intensity: { unit: "lux", label: "光照强度" },
  co2_level: { unit: "ppm", label: "CO₂ 浓度" },
};

export const METRIC_KEYS = Object.keys(METRICS);

/** 数据状态。顺序有意义：越靠后越"不可用"。 */
export const DATA_STATUS = ["fresh", "stale", "offline", "no_data"];

/** 新鲜度阈值默认值（秒）。可通过 env 覆盖。 */
export const DEFAULT_THRESHOLDS = { stale: 600, offline: 3600 };

/** 序列缺口判定阈值（秒）。相邻两点超过这个间隔就算断开。 */
export const DEFAULT_GAP_SECONDS = 1800;

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const iso = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** 秒差，用于新鲜度判定。任一无效则返回 null。 */
function ageSeconds(sampledAt, receivedAt, nowMs) {
  // 优先用采样时间判新鲜度：一个 3 小时前采的样本，即使 1 分钟前才收到，
  // 它反映的也是 3 小时前的环境，不能算"新鲜"。
  const basis = sampledAt || receivedAt;
  if (!basis) return null;
  const t = new Date(basis).getTime();
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.round((nowMs - t) / 1000));
}

/**
 * 判定数据状态。
 * @returns {{status:string, age_seconds:number|null, stale_after_seconds:number}}
 */
export function judgeFreshness(
  { sampled_at, received_at } = {},
  thresholds = DEFAULT_THRESHOLDS,
  nowMs = Date.now(),
) {
  const age = ageSeconds(iso(sampled_at), iso(received_at), nowMs);
  const stale = Number(thresholds.stale) || DEFAULT_THRESHOLDS.stale;
  const offline = Number(thresholds.offline) || DEFAULT_THRESHOLDS.offline;

  if (age === null) {
    // 一个时间都没有：不能说它新鲜，也不能说它离线——如实说"没有数据"。
    return { status: "no_data", age_seconds: null, stale_after_seconds: stale };
  }
  if (age > offline) {
    return { status: "offline", age_seconds: age, stale_after_seconds: stale };
  }
  if (age > stale) {
    return { status: "stale", age_seconds: age, stale_after_seconds: stale };
  }
  return { status: "fresh", age_seconds: age, stale_after_seconds: stale };
}

/**
 * 规整单条读数。
 *
 * 单位校验：上游给的单位如果与契约不符，**不换算**，标 unit_suspect。
 * 为什么不换算：76.1℉ 当 76.1℃ 会得出"严重高温"的错误结论，
 * 而静默换算又可能因为上游单位标错而算错。标出来让人看，比猜一个更安全。
 */
export function normalizeReading(metric, value, unitFromUpstream, timeQuality) {
  const spec = METRICS[metric];
  if (!spec) return null; // 不在白名单的指标一律丢弃
  const v = num(value);
  if (v === null) {
    return { metric, label: spec.label, value: null, unit: spec.unit, quality: "missing" };
  }
  const unit = unitFromUpstream ? String(unitFromUpstream).trim() : spec.unit;
  const unitOk = unit === spec.unit;
  return {
    metric,
    label: spec.label,
    value: v,
    unit: unitOk ? spec.unit : unit,
    unit_suspect: unitOk ? undefined : true,
    expected_unit: unitOk ? undefined : spec.unit,
    // 采样时间不可信时，值本身也可能是错的（比如补传的旧包），标 suspect
    quality: timeQuality === 0 ? "suspect" : "ok",
  };
}

/**
 * 规整棚摘要。
 * @param {object} raw 上游 summary 响应
 */
export function normalizeSummary(raw, thresholds = DEFAULT_THRESHOLDS, nowMs = Date.now()) {
  const src = raw && typeof raw === "object" ? raw : {};
  const received_at = iso(src.received_at);
  const sampled_at = iso(src.sampled_at);
  // time_quality 与 sampled_at 必须自洽：没有采样时间却说时间可信，是矛盾数据。
  let time_quality = num(src.time_quality);
  if (sampled_at === null) time_quality = 0;
  else if (time_quality === null) time_quality = 1;

  const fresh = judgeFreshness({ sampled_at, received_at }, thresholds, nowMs);

  const readings = Array.isArray(src.readings)
    ? src.readings
        .map((r) => normalizeReading(r?.metric, r?.value, r?.unit, time_quality))
        .filter(Boolean)
    : [];

  const present = new Set(readings.filter((r) => r.value !== null).map((r) => r.metric));
  const missing = METRIC_KEYS.filter((k) => !present.has(k));

  return {
    greenhouse_id: String(src.greenhouse_id || ""),
    greenhouse_name: String(src.greenhouse_name || ""),
    readings,
    missing,
    received_at,
    sampled_at,
    // 估算时间只作展示依据，绝不写入 sampled_at、也不参与新鲜度判定
    estimated_at: iso(src.estimated_at),
    // 采集是否无效：底层保留真实依据，供 prompt 分级判定，不能因值相同而被忽略
    collection_invalid: src.collection_invalid === true,
    time_quality,
    data_status: fresh.status,
    age_seconds: fresh.age_seconds,
    stale_after_seconds: fresh.stale_after_seconds,
  };
}

/**
 * 规整历史序列，并**显式计算缺口**。
 *
 * 为什么缺口必须显式：折线图如果只是把有点的地方连起来，
 * "断了两小时"会画成一条平滑直线，读图的人会以为那两小时一切正常。
 * 这是最容易骗到人的一种失真。
 */
export function normalizeSeries(raw, { gapSeconds = DEFAULT_GAP_SECONDS } = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const metrics = Array.isArray(src.metrics)
    ? src.metrics.filter((m) => METRIC_KEYS.includes(m))
    : [];

  const points = (Array.isArray(src.points) ? src.points : [])
    .map((p) => {
      const sampled_at = iso(p?.sampled_at);
      const received_at = iso(p?.received_at ?? p?.t);
      const t = sampled_at || received_at;
      if (!t) return null; // 连时间都没有的点无法定位，丢弃而不是猜
      const values = {};
      for (const m of metrics) {
        const v = num(p?.values?.[m]);
        if (v !== null) values[m] = v; // 缺失的 metric 不写 key，不补 0
      }
      return { t, sampled_at, received_at, values };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(a.t) - new Date(b.t));

  // 缺口：相邻点间隔超过阈值
  const gaps = [];
  for (let i = 1; i < points.length; i++) {
    const prev = new Date(points[i - 1].t).getTime();
    const cur = new Date(points[i].t).getTime();
    const delta = (cur - prev) / 1000;
    if (delta > gapSeconds) {
      gaps.push({
        from: points[i - 1].t,
        to: points[i].t,
        seconds: Math.round(delta),
        reason: "no_data",
      });
    }
  }

  const units = {};
  for (const m of metrics) units[m] = METRICS[m].unit;

  return {
    greenhouse_id: String(src.greenhouse_id || ""),
    metrics,
    points,
    gaps,
    gap_threshold_seconds: gapSeconds,
    downsampled: src.downsampled === true,
    units,
    // 整段没有点时，明确说明是"这段没有数据"，而不是"数据是 0"
    empty: points.length === 0,
  };
}

/**
 * 规整照片元数据。
 * 只输出白名单字段；上游内部地址、账号一律不带出。
 */
export function normalizePhoto(raw, { sign } = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const id = String(src.id || "").slice(0, 120);
  const ghId = String(src.greenhouse_id || "").slice(0, 120);
  if (!id) return null;

  const captured_at = iso(src.captured_at);
  const received_at = iso(src.received_at);
  const available = src.available !== false;
  const thumbAvailable = src.thumb_available !== false;

  // 链接由服务端签名，客户端拿到的是自家路径，改不动归属
  const link = (size) => {
    if (typeof sign !== "function") return null;
    const token = sign({ photoId: id, greenhouseId: ghId, size });
    return token ? `/api/v2/greenhouse-photos/${encodeURIComponent(token)}` : null;
  };

  return {
    id,
    greenhouse_id: ghId,
    device_id: src.device_id ? String(src.device_id).slice(0, 120) : null,
    captured_at,
    received_at,
    // 拍摄时间不知道就说不知道，不拿接收时间顶替
    captured_at_known: captured_at !== null,
    source: ["camera", "robot", "upload"].includes(src.source) ? src.source : "camera",
    available,
    thumb_available: thumbAvailable,
    thumb_url: thumbAvailable ? link("thumb") : null,
    full_url: available ? link("full") : null,
    width: num(src.width),
    height: num(src.height),
  };
}

/**
 * 判定上游的 `scope_complete` 该按哪种语义处理。
 *
 * **该字段是必填的**（见 integration/greenhouse-read-api.yaml）。三种取值行为完全不同，
 * 写错会造成两类故障：
 *   · 把 false 当 true  → 空列表被当成"你没有任何棚"（拒绝访问，用户看不到数据）
 *   · 把缺失当 false    → 上游没声明时退回 AI 授权表（**越权放行**）
 * 后者更危险，所以缺失一律拒绝读取，不做"宽松推断"。
 *
 * 为什么缺失不推断：早期版本对"缺失 + 有列表"按列表约束、"缺失 + 空列表"不作约束。
 * 后者等于把"上游什么都没说"当成"上游没有限制"，一旦真实接口漏传该字段且返回空列表，
 * AI 侧就只按自己的授权表放行——而 AI 侧授权表是"管理员给了哪些棚"，
 * 不代表"这个温室账号真的能看这些棚"。两个概念不能混。
 *
 * @param {boolean|undefined|null} declared 上游声明的值（原样，不要预先 `!== false`）
 * @param {string[]} greenhouseIds 上游给的棚列表
 * @returns {{mode:"filtered"|"unfiltered"|"undeclared", scope:Set<string>|null, deny:boolean, reason:string}}
 *   filtered   → 上游确实按用户过滤，棚列表是完整答案，可作为约束
 *   unfiltered → 上游明确说不提供可信棚范围，按约定退回 AI 侧逐棚授权
 *   undeclared → 上游没声明（契约违规），**拒绝读取**
 */
export function resolveScopeComplete(declared, greenhouseIds = []) {
  const ids = Array.isArray(greenhouseIds) ? greenhouseIds.map(String) : [];

  if (declared === true) {
    return {
      mode: "filtered",
      scope: new Set(ids),
      deny: false,
      reason: "上游声明已按用户过滤，棚列表即完整范围",
    };
  }
  if (declared === false) {
    // 只有"明确声明不支持过滤"才退回 AI 侧逐棚授权。
    // 这是唯一允许退回的情形，且必须由上游明说，不能由我们推断。
    return {
      mode: "unfiltered",
      scope: null,
      deny: false,
      reason: "上游声明不提供可信棚范围，按约定退回 AI 侧逐棚授权",
    };
  }

  // 缺失/null：契约违规。拒绝读取，不推断、不退回授权表。
  return {
    mode: "undeclared",
    scope: new Set(),
    deny: true,
    reason:
      "上游未声明 scope_complete（契约要求必填），无法判断棚范围是否可信，已拒绝读取",
  };
}

/**
 * 计算摘要的数据指纹。
 *
 * 用途：用户看到的预览是一个版本，提交时服务端重新取数可能是另一个版本
 * （中间隔了几秒，设备又上报了一次）。必须能判断"这两个是不是同一份数据"，
 * 否则回答里引用的读数与用户刚确认的读数可能不一致，而用户不知道。
 *
 * 指纹只取**能代表数据身份的字段**：采样时间 + 接收时间 + 各指标值。
 * 不取 fetched_at（那是"什么时候取的"，不影响数据本身）。
 *
 * **用 SHA-256 而不是 32 位简单哈希**：
 * 32 位哈希只有约 43 亿种取值，按生日界，约 6.5 万次不同内容就有 50% 概率撞上；
 * 传感器数据每天都在变，长期跑下来碰撞是必然会发生的，不是理论风险。
 * 一旦碰撞，"数据变了"会被判成"没变"，用户看到的和模型收到的就不是同一份——
 * 而这正是这个指纹要防的事。SHA-256 截断到 16 字节（32 个十六进制字符），
 * 碰撞概率低到可以忽略，长度也还在可读范围内。
 */
export function summaryFingerprint(summary) {
  const s = summary || {};
  const readings = (s.readings || [])
    .filter((r) => r.value !== null)
    .map((r) => `${r.metric}=${r.value}`)
    .sort()
    .join(",");
  // 字段之间用 \u0000 分隔而不是普通分隔符：
  // 否则 "a|b" 与 "a" + "|b" 这类拼接歧义可能让不同内容算出相同输入。
  // 可信度依据（估算时间/时间质量/采集无效）同样属于"这一份数据"的版本身份：
  // 只读数相同但可信状态变化时，预览与提交也必须判定为版本变化。
  const basis = [
    s.sampled_at || "",
    s.received_at || "",
    s.data_status || "",
    s.estimated_at || "",
    s.time_quality === undefined || s.time_quality === null ? "" : String(s.time_quality),
    s.collection_invalid === true ? "1" : "0",
    readings,
  ].join("\u0000");
  const hex = createHash("sha256").update(basis, "utf8").digest("hex");
  return `v${hex.slice(0, 32)}`;
}

/**
 * 把摘要压成"给模型看的最小摘要"。
 *
 * 关键约束：只放数值、单位、时间、状态，**不放**内部 ID、设备号、原始 JSON。
 * 模型不需要这些，放进去只会增加泄漏面和 token 消耗。
 */
export function toPromptDigest(summary, { maxReadings = 8 } = {}) {
  const s = summary || {};
  const lines = [];
  const name = s.greenhouse_name || s.greenhouse_id || "该棚";
  const statusText = {
    fresh: "数据正常",
    stale: "数据已过期",
    offline: "设备离线",
    no_data: "无数据",
  }[s.data_status] || "状态未知";

  lines.push(`【${name}】${statusText}`);

  // 给模型看的时间也用可读格式：ISO 串（2026-11-25T02:15:53.527Z）里的 Z 和毫秒
  // 对模型理解没有帮助，反而占 token。但**不能**为了好看而丢掉时区含义，
  // 所以统一转成带明确时区的本地格式。
  const readable = (t) => {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return String(t);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  if (s.sampled_at) {
    lines.push(`采样时间：${readable(s.sampled_at)}`);
  } else if (s.received_at) {
    // 明确写"未知"，不给模型一个可以被当成采样时间的替代值
    lines.push(`采样时间未知（平台于 ${readable(s.received_at)} 收到）`);
  }

  // §C.5 时间依据必须显式：time_quality=0 时即使有采样时间也是不可信的
  // （可能为断网补传/估算），不得让模型把历史样本当成实时状态。
  if (s.time_quality === 0) {
    lines.push('时间依据：不可信（可能为断网补传或估算），本摘要不代表设备当前实时状态。');
    if (s.estimated_at) {
      lines.push(`估算时间：${readable(s.estimated_at)}，估算时间不是设备采样时间，不得当作实时事实。`);
    }
  } else if (s.estimated_at) {
    lines.push(`时间依据：含估算时间 ${readable(s.estimated_at)}，估算时间不是设备采样时间，不得当作实时事实。`);
  } else if (s.sampled_at) {
    lines.push('时间依据：设备采样时间可信。');
  }
  if (s.collection_invalid === true) {
    lines.push('采集状态：本次采集无效（collection_invalid），读数不得作为当前实测。');
  }

  const notRealtime =
    s.time_quality === 0 ||
    s.collection_invalid === true ||
    Boolean(s.estimated_at) ||
    s.data_status !== "fresh";

  const vals = (s.readings || [])
    .filter((r) => r.value !== null)
    .slice(0, maxReadings)
    .map((r) => {
      let tag = r.unit_suspect ? "（单位存疑）" : "";
      // 采样时间不可信时读数同样存疑（补传旧包），逐项标注，不冒充实时读数
      if (r.quality === "suspect") tag += "（采样时间不可信，读数存疑）";
      return `${r.label} ${r.value}${r.unit}${tag}`;
    });

  if (vals.length) {
    lines.push(`${notRealtime ? "历史/存疑读数（非实时）" : "当前读数"}：${vals.join("、")}`);
  }

  if ((s.missing || []).length) {
    lines.push(`未返回：${s.missing.map((m) => METRICS[m]?.label || m).join("、")}`);
  }

  if (s.data_status === "stale" || s.data_status === "offline") {
    lines.push(`注意：数据为 ${s.age_seconds} 秒前，不能当作当前状态。`);
  }

  return lines.join("\n");
}
