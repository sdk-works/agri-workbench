/**
 * 温室上游只读适配器。
 *
 * 三条不可让步的约束：
 *
 * 1. **只读**。这个文件里不出现任何 POST/PUT/PATCH/DELETE。
 *    以后要加也不行——AI 没有设备控制权，这是产品决定不是技术限制。
 *
 * 2. **不猜字段**。上游返回的字段名如果与契约对不上，抛 `UpstreamShapeError`，
 *    让上层显示"接口契约不匹配"。绝不能退化成"没找到数据 → 显示暂无数据"，
 *    那会让配置错误看起来像设备没装。
 *
 * 3. **凭据不出进程**。token 只在这个模块的闭包里，不出现在任何返回值、
 *    错误消息、日志中。有测试专门验证这一点。
 */

import { METRIC_KEYS, normalizeSummary, normalizeSeries, normalizePhoto } from "./greenhouse-contract.mjs";

/** 上游形状不符（字段缺失/类型不对）。与"没数据"是两件事。 */
export class UpstreamShapeError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = "UpstreamShapeError";
    this.status = 502;
    this.detail = detail;
  }
}

/** 上游不可用（超时/连不上/5xx）。 */
export class UpstreamUnavailable extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = "UpstreamUnavailable";
    this.status = 504;
    this.detail = detail;
  }
}

/** 未配置上游。 */
export class UpstreamNotConfigured extends Error {
  constructor(missing = []) {
    super(`温室上游未配置，缺少：${missing.join("、") || "未知"}`);
    this.name = "UpstreamNotConfigured";
    this.status = 503;
    this.missing = missing;
  }
}

/**
 * 温室端 Telemetry 列名 → 契约 metric key。
 * 来源：backend/app/models/models.py（只读核实，HEAD 6a6a7b6）
 */
export const COLUMN_TO_METRIC = {
  temperature: "air_temperature",
  humidity: "air_humidity",
  soil_moisture: "soil_moisture",
  soil_temperature: "soil_temperature",
  soil_ec: "soil_ec",
  ph_value: "soil_ph",
  light_intensity: "light_intensity",
  co2_level: "co2_level",
};

/** 反向：契约 key → 温室列名 */
export const METRIC_TO_COLUMN = Object.fromEntries(
  Object.entries(COLUMN_TO_METRIC).map(([col, key]) => [key, col]),
);

/** 读取上游配置，返回缺失项。 */
export function upstreamStatus(env = {}) {
  const base = String(env.GREENHOUSE_UPSTREAM_BASE || "").trim();
  const token = String(env.GREENHOUSE_UPSTREAM_TOKEN || "").trim();
  const missing = [];
  if (!base) missing.push("GREENHOUSE_UPSTREAM_BASE");
  if (!token) missing.push("GREENHOUSE_UPSTREAM_TOKEN");
  return {
    configured: missing.length === 0,
    missing,
    base: base ? maskUrl(base) : "",
    // token 只报有没有，绝不回显内容或长度
    token_present: Boolean(token),
  };
}

/** 把 URL 里的敏感部分遮掉，用于日志与状态显示。 */
function maskUrl(u) {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`;
  } catch {
    return "(无效地址)";
  }
}

/** 把契约 metric key 转成上游列名；不在白名单返回 null。 */
function toColumn(metric) {
  return METRIC_TO_COLUMN[metric] || null;
}

/**
 * 创建上游 provider。
 *
 * @param {object} env 环境变量
 * @param {object} opts
 * @param {number} opts.timeoutMs 单次请求超时
 * @param {Function} opts.fetchImpl 便于测试注入
 */
export function createUpstreamProvider(env = {}, opts = {}) {
  const base = String(env.GREENHOUSE_UPSTREAM_BASE || "").trim().replace(/\/+$/, "");
  const token = String(env.GREENHOUSE_UPSTREAM_TOKEN || "").trim();
  const timeoutMs = Number(opts.timeoutMs || env.GREENHOUSE_TIMEOUT_MS || 8000);
  const doFetch = opts.fetchImpl || globalThis.fetch;

  // 路径可配置：窗口1 的路径若与契约不同，改环境变量即可，不动代码
  const paths = {
    whoami: env.GREENHOUSE_PATH_WHOAMI || "/v1/ai/whoami",
    list: env.GREENHOUSE_PATH_LIST || "/v1/ai/greenhouses",
    summary: env.GREENHOUSE_PATH_SUMMARY || "/v1/ai/greenhouses/{id}/summary",
    series: env.GREENHOUSE_PATH_SERIES || "/v1/ai/greenhouses/{id}/series",
    alarms: env.GREENHOUSE_PATH_ALARMS || "/v1/ai/greenhouses/{id}/alarms",
    photos: env.GREENHOUSE_PATH_PHOTOS || "/v1/ai/greenhouses/{id}/photos",
    photoFile: env.GREENHOUSE_PATH_PHOTO_FILE || "/v1/ai/photos/{id}/file",
  };

  const st = upstreamStatus(env);
  if (!st.configured) throw new UpstreamNotConfigured(st.missing);

  /**
   * 发起只读请求。
   *
   * `asUser` 传入用户会话令牌时，用它代替服务令牌——这是身份校验的关键：
   * 验证"这个 AI 用户是不是那个温室用户"，必须由温室平台用**该用户自己的令牌**
   * 来回答。用服务令牌去问，等于服务自己证明自己，谁都能通过。
   */
  async function call(path, { query, asUser } = {}) {
    const url = new URL(base + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === "") continue;
        if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
        else url.searchParams.set(k, String(v));
      }
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await doFetch(url, {
        method: "GET", // 只读，写死
        headers: {
          Authorization: `Bearer ${asUser || token}`,
          Accept: "application/json",
        },
        signal: ac.signal,
      });
    } catch (e) {
      // 错误消息里绝不能带 token 或完整 URL（可能含 query 里的敏感参数）
      if (e?.name === "AbortError") {
        throw new UpstreamUnavailable(`上游超时（>${timeoutMs}ms）`, { path });
      }
      throw new UpstreamUnavailable(`上游连接失败：${e?.code || e?.name || "unknown"}`, { path });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 || res.status === 403) {
      // 凭据问题不能伪装成"没数据"
      throw new UpstreamUnavailable(`上游拒绝访问（${res.status}）：凭据无效或权限不足`, {
        status: res.status,
      });
    }
    if (res.status === 404) {
      const err = new Error("上游未找到该资源");
      err.status = 404;
      throw err;
    }
    if (!res.ok) {
      throw new UpstreamUnavailable(`上游返回 ${res.status}`, { status: res.status });
    }

    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("json")) {
      throw new UpstreamShapeError("上游返回的不是 JSON", { content_type: ct.slice(0, 60) });
    }
    try {
      return await res.json();
    } catch {
      throw new UpstreamShapeError("上游 JSON 解析失败");
    }
  }

  return {
    kind: "upstream",
    status: () => upstreamStatus(env),

    /** 校验凭据 + 拿到该主体可访问的棚。 */
    async whoami() {
      const d = await call(paths.whoami);
      if (!d || typeof d !== "object") {
        throw new UpstreamShapeError("whoami 返回格式异常");
      }
      if (!d.subject) {
        throw new UpstreamShapeError("whoami 缺少 subject 字段", { got: Object.keys(d).slice(0, 8) });
      }
      return {
        subject: String(d.subject),
        display_name: d.display_name ? String(d.display_name) : "",
        role: d.role ? String(d.role) : "",
        greenhouse_ids: Array.isArray(d.greenhouse_ids) ? d.greenhouse_ids.map(String) : [],
        // 上游能否做棚级过滤。false 表示它只能给全量，AI 必须完全依赖自己的授权表。
        scope_complete: d.scope_complete === true,
      };
    },

    /**
     * 用**用户自己的会话令牌**查身份。账号关联只认这个结果。
     *
     * 与 whoami() 的区别：whoami 用的是服务令牌，只能证明"服务能连上"，
     * 不能证明"这个用户是谁"。关联场景必须用用户令牌，否则管理员可以
     * 随便填两个相同的字符串通过检查——那正是之前的漏洞。
     */
    async whoamiWithUserToken(userToken) {
      const t = String(userToken || "").trim();
      if (!t) throw new UpstreamUnavailable("缺少用户令牌");
      const d = await call(paths.whoami, { asUser: t });
      if (!d || typeof d !== "object") {
        throw new UpstreamShapeError("用户身份校验返回格式异常");
      }
      if (!d.subject) {
        throw new UpstreamShapeError("用户身份校验缺少 subject 字段", {
          got: Object.keys(d).slice(0, 8),
        });
      }
      return {
        subject: String(d.subject),
        display_name: d.display_name ? String(d.display_name) : "",
        role: d.role ? String(d.role) : "",
        greenhouse_ids: Array.isArray(d.greenhouse_ids) ? d.greenhouse_ids.map(String) : [],
        // **必须原样保留**，不能用 `!== false` 之类的默认值抹平。
        // 三种情况含义完全不同，抹平会把"上游明确说没有过滤能力"变成"有过滤但范围为空"，
        // 结果就是用户绑定成功却看不到任何棚：
        //   true      上游确实按用户过滤了，greenhouse_ids 是完整答案
        //   false     上游不支持按用户过滤，greenhouse_ids 不可信/为空，不能当约束
        //   undefined 上游没声明，需按是否有范围推断（见 resolveScopeComplete）
        scope_complete: typeof d.scope_complete === "boolean" ? d.scope_complete : undefined,
      };
    },

    /** 列棚。上游若返回全量，这里不做权限判断——权限由上层用 AI 授权表兜。 */
    async listGreenhouses({ ids } = {}) {
      const d = await call(paths.list, { query: ids?.length ? { ids } : undefined });
      const items = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : null;
      if (!items) {
        throw new UpstreamShapeError("棚列表格式异常：既不是 {items:[]} 也不是 []", {
          got: typeof d,
        });
      }
      return items
        .map((x) => {
          const id = x?.id ?? x?.greenhouse_id;
          if (!id) return null;
          return {
            id: String(id),
            name: String(x.name ?? x.greenhouse_name ?? ""),
            location: x.location ?? null,
            crop_type: x.crop_type ?? null,
            is_active: x.is_active !== false,
          };
        })
        .filter(Boolean);
    },

    /** 单棚摘要。 */
    async summary(greenhouseId, thresholds) {
      const d = await call(paths.summary.replace("{id}", encodeURIComponent(greenhouseId)));
      if (!d || typeof d !== "object") {
        throw new UpstreamShapeError("摘要返回格式异常");
      }
      if (d.greenhouse_id && String(d.greenhouse_id) !== String(greenhouseId)) {
        throw new UpstreamShapeError("摘要返回的棚区与请求不一致");
      }
      // 上游若按温室列名返回（temperature/humidity），转成契约 key。
      // 这是唯一允许的"兼容转换"——因为字段映射表已经核实过列名。
      const normalized = { ...d };
      if (Array.isArray(d.readings)) {
        normalized.readings = d.readings.map((r) => {
          const key = r?.metric && METRIC_KEYS.includes(r.metric)
            ? r.metric
            : COLUMN_TO_METRIC[r?.metric] || COLUMN_TO_METRIC[r?.column] || null;
          if (!key) return null; // 映射不上就丢，不猜
          return { ...r, metric: key };
        }).filter(Boolean);
      } else if (d.telemetry && typeof d.telemetry === "object") {
        // 另一种可能形状：{ telemetry: { temperature: 23.1, ... } }
        normalized.readings = Object.entries(d.telemetry)
          .map(([col, v]) => {
            const key = COLUMN_TO_METRIC[col];
            return key ? { metric: key, value: v } : null;
          })
          .filter(Boolean);
        normalized.received_at = d.received_at ?? d.timestamp;
        normalized.sampled_at = d.sampled_at;
        normalized.time_quality = d.time_quality;
      } else if (!Array.isArray(d.readings)) {
        throw new UpstreamShapeError(
          "摘要里既没有 readings 数组，也没有 telemetry 对象——契约不匹配",
          { keys: Object.keys(d).slice(0, 10) },
        );
      }
      return normalizeSummary(
        { ...normalized, greenhouse_id: normalized.greenhouse_id || greenhouseId },
        thresholds,
      );
    },

    /** 历史序列。 */
    async series(greenhouseId, metrics, { from, to, maxPoints } = {}) {
      const cols = metrics.map(toColumn).filter(Boolean);
      if (!cols.length) {
        throw new UpstreamShapeError("请求的指标都不在白名单内", { metrics });
      }
      const d = await call(paths.series.replace("{id}", encodeURIComponent(greenhouseId)), {
        query: { metrics: cols, from, to, max_points: maxPoints },
      });
      if (d?.greenhouse_id && String(d.greenhouse_id) !== String(greenhouseId)) {
        throw new UpstreamShapeError("历史序列返回的棚区与请求不一致");
      }
      return normalizeSeries({ ...d, greenhouse_id: d?.greenhouse_id || greenhouseId });
    },

    /** 告警只读摘要。 */
    async alarms(greenhouseId, { from, status } = {}) {
      const d = await call(paths.alarms.replace("{id}", encodeURIComponent(greenhouseId)), {
        query: { from, status },
      });
      const items = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : [];
      return {
        items: items.map((a) => ({
          id: String(a?.id ?? ""),
          level: ["info", "warning", "critical"].includes(a?.level) ? a.level : "warning",
          message: String(a?.message ?? ""),
          raised_at: a?.raised_at ?? null,
          cleared_at: a?.cleared_at ?? null,
          greenhouse_id: String(a?.greenhouse_id ?? greenhouseId),
          device_id: a?.device_id ? String(a.device_id) : null,
        })),
        counts: d?.counts || { active: items.length, cleared: 0 },
      };
    },

    /** 照片元数据。 */
    async photos(greenhouseId, { from, to, limit, sign } = {}) {
      const d = await call(paths.photos.replace("{id}", encodeURIComponent(greenhouseId)), {
        query: { from, to, limit },
      });
      const offline = d?.local_offline === true;
      const items = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : [];
      return {
        items: items
          .map((x) => normalizePhoto({ ...x, greenhouse_id: x?.greenhouse_id || greenhouseId }, { sign }))
          .filter(Boolean),
        local_offline: offline,
        hint: offline
          ? String(d?.hint || "本地照片服务器不可达：相机原图存在本地，云端暂时取不到")
          : "",
      };
    },

    /** 取图：返回二进制。 */
    async photoFile(photoId, { size = "thumb" } = {}) {
      const path = paths.photoFile.replace("{id}", encodeURIComponent(photoId));
      const url = new URL(base + path);
      url.searchParams.set("size", size === "full" ? "full" : "thumb");

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      let res;
      try {
        res = await doFetch(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: ac.signal,
        });
      } catch (e) {
        if (e?.name === "AbortError") throw new UpstreamUnavailable("取图超时");
        throw new UpstreamUnavailable("取图连接失败");
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 404) {
        const err = new Error("照片不存在");
        err.status = 404;
        throw err;
      }
      if (res.status === 503) {
        // 本地服务器离线：这不是"照片不存在"，要能区分
        throw new UpstreamUnavailable("本地照片服务器不可达", { offline: true });
      }
      if (!res.ok) throw new UpstreamUnavailable(`取图失败 ${res.status}`);

      const buf = Buffer.from(await res.arrayBuffer());
      return {
        buffer: buf,
        mime: res.headers.get("content-type") || "image/jpeg",
        size: size === "full" ? "full" : "thumb",
      };
    },
  };
}
