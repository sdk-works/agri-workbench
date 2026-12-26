/**
 * 温室只读读取器：把「权限 → 上游 → 契约」三层串起来。
 *
 * 分层理由：
 *   · 权限层（greenhouse-access）：决定"这个人能不能看这个棚"
 *   · 上游层（greenhouse-upstream）：决定"数据从哪来、怎么拿"
 *   · 契约层（greenhouse-contract）：决定"拿到的数据怎么摆才不撒谎"
 *
 * 这个文件只做编排，不做判断。判断都在上面三层，各自可单测。
 *
 * **失败语义必须分开**，因为对用户意味着完全不同的事：
 *   503 未接入      → "还没接通，缺 X"
 *   502 契约不匹配  → "接口对不上"（不是没数据！）
 *   504 上游超时    → "平台暂时不可用"
 *   403 无权限      → "无权查看"
 *   200 空列表      → "你确实没有棚"（这才是真的没有）
 */

import {
  accessibleGreenhouses,
  identityFor,
  signPhotoToken,
  verifyPhotoToken,
  isAdmin,
} from "./greenhouse-access.mjs";
import {
  UpstreamNotConfigured,
  UpstreamShapeError,
  UpstreamUnavailable,
  upstreamStatus,
} from "./greenhouse-upstream.mjs";
import {
  DEFAULT_THRESHOLDS,
  toPromptDigest,
  summaryFingerprint,
  resolveScopeComplete,
  METRICS,
} from "./greenhouse-contract.mjs";

const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};

/**
 * @param {object} o
 * @param {object} o.repo
 * @param {object} o.env
 * @param {object|null} o.provider 上游 provider；null 表示未配置（fail-closed）
 */
export function createGreenhouseReader({ repo, env = {}, provider = null } = {}) {
  const configured = Boolean(provider);
  const thresholds = {
    stale: Number(env.GREENHOUSE_STALE_SECONDS) || DEFAULT_THRESHOLDS.stale,
    offline: Number(env.GREENHOUSE_OFFLINE_SECONDS) || DEFAULT_THRESHOLDS.offline,
  };

  /** 未接入时统一抛 503，不返回空数组假装"你没有棚"。 */
  function requireProvider() {
    if (!configured) {
      const st = upstreamStatus(env);
      throw new UpstreamNotConfigured(st.missing);
    }
    return provider;
  }

  /**
   * 计算某用户实际能读的棚。
   *
   * **三层取交集，任何一层为空就读不到**：
   *   ① AI 侧逐棚授权表（管理员授予）
   *   ② 温室身份映射（AI 用户 ↔ 温室用户，必须已绑定且未过期）
   *   ③ 身份快照里上游声明的棚范围（仅当上游确实做棚级过滤时）
   *
   * 为什么必须带 ②：早期版本只查 ①，`identityFor()` 存了却没人读——
   * 那等于白做，"这个 AI 用户是谁"和"他能看哪些棚"完全脱钩。
   * 现在的语义是：先证明你是谁（②），再看管理员给了你哪些棚（①）。
   *
   * @returns {Promise<{ids:Set<string>|null, identity:object|null, reason?:string}>}
   *          ids 为 null 表示不限（管理员且上游无棚级过滤）
   */
  async function resolveScope(u) {
    const admin = isAdmin(u) || u.scope_all === true;

    // ② 身份映射：非管理员必须先绑定，且不能过期
    let identity = null;
    if (!admin) {
      identity = await identityFor(repo, u);
      if (!identity) return { ids: new Set(), identity: null, reason: "no_identity" };
      if (identity.stale) return { ids: new Set(), identity, reason: "identity_stale" };
    } else {
      // 管理员也读一下用于状态展示，但不强制
      identity = await identityFor(repo, u).catch(() => null);
    }

    // ① AI 授权表
    const allowed = await accessibleGreenhouses(repo, u); // null = 管理员不限

    // ③ 身份快照里的上游范围。三态判定：
    //   true       上游按用户过滤 → 棚列表是完整答案，作约束
    //   false      上游明说不提供可信范围 → 按约定退回 AI 侧逐棚授权（唯一允许退回的情形）
    //   undeclared 上游没声明（契约违规）→ **拒绝读取**，不推断、不退回授权表
    let identityScope = null;
    let scopeMode = "none";
    let scopeReason = "";
    if (identity) {
      const r = resolveScopeComplete(
        identity.upstream_scope_complete,
        identity.upstream_greenhouse_ids,
      );
      identityScope = r.scope;
      scopeMode = r.mode;
      scopeReason = r.reason;
      // 契约违规：直接拒绝，连管理员也不放行。
      // 为什么管理员也拒：连"上游有没有按用户过滤"都不知道时，
      // 任何放行都是在猜。宁可让运维看到明确报错去补字段。
      if (r.deny) {
        return {
          ids: new Set(),
          identity,
          reason: "scope_undeclared",
          scope_mode: scopeMode,
          scope_reason: scopeReason,
        };
      }
    }

    if (allowed === null && identityScope === null) {
      return { ids: null, identity, scope_mode: scopeMode, scope_reason: scopeReason };
    }

    // 求交集：从最严的一边开始
    let out;
    if (allowed === null) out = new Set(identityScope);
    else if (identityScope === null) out = new Set(allowed);
    else out = new Set([...allowed].filter((id) => identityScope.has(id)));

    return { ids: out, identity, scope_mode: scopeMode, scope_reason: scopeReason };
  }

  /**
   * 单棚权限校验。**必须走 resolveScope，不能直接用 assertCanRead**——
   * 后者只查 AI 授权表，会绕过身份映射校验，等于单棚接口比列表接口宽松。
   */
  async function assertScopeRead(u, greenhouseId) {
    const { ids, reason } = await resolveScope(u);
    if (ids === null) return true; // 管理员且上游无棚级过滤
    if (!greenhouseId || !ids.has(String(greenhouseId))) {
      // 身份问题给出可操作提示；其余一律 403，不区分"棚不存在"
      if (reason === "no_identity") fail("尚未关联温室账号，请先完成账号关联", 403);
      if (reason === "identity_stale") fail("温室账号关联已过期，请重新绑定", 403);
      if (reason === "scope_undeclared") {
        // 这是上游契约违规，不是用户权限问题。用 502 区分，方便运维定位。
        fail(
          "温室平台未返回 scope_complete 字段（契约要求必填），无法确认你的棚范围，已拒绝读取",
          502,
        );
      }
      fail("无权访问该棚区", 403);
    }
    return true;
  }

  /** 计算实际可读的棚。 */
  async function visibleGreenhouses(u) {
    const p = requireProvider();
    const { ids: allowed, identity, reason } = await resolveScope(u);

    // 身份未绑定/过期：直接给空，并把原因带上去，让页面能说清楚
    if (allowed !== null && allowed.size === 0 && (reason || !identity)) {
      return { items: [], blocked: reason || "no_identity", identity };
    }

    let items = await p.listGreenhouses(
      allowed === null ? {} : { ids: [...allowed] },
    );

    // 双保险：即使上游没按 ids 过滤（当前实现就是如此），这里再筛一遍
    if (allowed !== null) {
      items = items.filter((x) => allowed.has(x.id));
    }
    return { items, blocked: "", identity };
  }

  // 连通性探测结果缓存。探一次要打上游，不能每次开页面都探。
  // 60 秒过期：上游挂掉后最多一分钟内页面就会改口说"连不上"。
  let probe = { at: 0, ok: false, detail: "", checked_at: "" };
  const PROBE_TTL_MS = 60_000;

  /**
   * 真实探测上游是否可用。
   *
   * 为什么必须有这一步：`configured` 只能说明"环境变量填了"，
   * 不代表地址可达、令牌有效、接口形状对。把 configured 当成 live 显示，
   * 用户会以为"配置好了=实时可用"，实际可能一直是 502。
   *
   * 三种状态必须分开：
   *   configured=false → 未接入（没配）
   *   configured=true + probe.ok=false → 已配置但连不上（配错了/上游挂了）
   *   configured=true + probe.ok=true  → 真的可用
   */
  async function probeUpstream({ force = false } = {}) {
    if (!configured) return { ok: false, detail: "未配置上游", checked_at: "" };
    if (!force && Date.now() - probe.at < PROBE_TTL_MS) return probe;
    try {
      const me = await provider.whoami();
      probe = {
        at: Date.now(),
        ok: true,
        detail: `已连通（身份 ${me.subject}${me.scope_complete ? "" : "，上游不支持棚级过滤"}）`,
        checked_at: new Date().toISOString(),
      };
    } catch (e) {
      probe = {
        at: Date.now(),
        ok: false,
        detail: String(e?.message || e).slice(0, 200),
        checked_at: new Date().toISOString(),
      };
    }
    return probe;
  }

  return {
    // 身份关联需要拿到 provider 去验证用户令牌。做成方法而不是暴露字段，
    // 是为了让"未配置时返回 null"这件事显式——调用方必须处理 null。
    __provider: () => provider,

    /**
     * 状态。**`live` 表示"实测可用"，不是"配置存在"。**
     * 早期版本用 `live = configured`，页面会把"填了环境变量"显示成"实时可用"。
     * 现在 live 只有在探测通过时才为 true；探不通就明确说"已配置但连不上"。
     */
    async status({ probe: doProbe = true, force = false } = {}) {
      const st = upstreamStatus(env);
      const p = doProbe ? await probeUpstream({ force }) : probe;
      const live = st.configured && p.ok === true;
      return {
        configured: st.configured,
        missing: st.missing,
        base: st.base,
        token_present: st.token_present,
        thresholds,
        // 三态：not_configured / unreachable / live
        state: !st.configured ? "not_configured" : p.ok ? "live" : "unreachable",
        live,
        probe: {
          ok: p.ok === true,
          detail: p.detail,
          checked_at: p.checked_at,
          cached: doProbe && Date.now() - probe.at < PROBE_TTL_MS,
        },
        note: !st.configured
          ? `未接入：缺少 ${st.missing.join("、")}。页面显示「未接通」，不显示任何数值。`
          : p.ok
            ? "上游已连通（只读）"
            : `已配置但连不上：${p.detail}。页面显示「已配置但连不上」，不显示任何数值。`,
      };
    },

    /** 棚列表。空列表是合法结果（确实没授权），不是错误。 */
    async list(u, { withLatest = true } = {}) {
      const { items, blocked, identity } = await visibleGreenhouses(u);

      // 身份未绑定/过期时，把原因带出去：页面要说"请先绑定账号"，
      // 而不是"你没有棚"——后者会让人以为管理员没授权。
      const blockedInfo = blocked
        ? {
            blocked,
            message:
              blocked === "identity_stale"
                ? "温室账号关联已过期，请重新绑定后再查看"
                : blocked === "scope_undeclared"
                  ? "温室平台未返回棚范围声明（scope_complete），无法确认权限，已拒绝读取。请联系温室平台侧补全该字段。"
                  : "尚未关联温室账号，请先在「组织与权限」里完成关联",
            identity: identity
              ? { greenhouse_user_id: identity.greenhouse_user_id, age_hours: identity.age_hours }
              : null,
          }
        : null;

      // 摘要可选：列表页先出名字，避免 N 个棚就 N 次上游调用拖慢首屏
      if (!withLatest) {
        return { items, live: true, count: items.length, blocked: blockedInfo };
      }
      // 走到这里说明上游调用成功了（visibleGreenhouses 已打通），
      // 所以这里的 live:true 是有依据的，不是"配置存在"的推断。

      const out = [];
      for (const g of items) {
        try {
          const s = await provider.summary(g.id, thresholds);
          out.push({ ...g, summary: s });
        } catch (e) {
          // 单棚失败不拖垮整页：把这个棚标成错误，其他照常显示
          out.push({
            ...g,
            summary: null,
            summary_error: {
              kind: e instanceof UpstreamShapeError ? "shape" : e instanceof UpstreamUnavailable ? "upstream" : "unknown",
              message: String(e?.message || e).slice(0, 200),
            },
          });
        }
      }
      return { items: out, live: true, count: out.length, blocked: blockedInfo };
    },

    /** 单棚摘要。先校验权限，再取数。 */
    async summary(u, greenhouseId) {
      await assertScopeRead(u, greenhouseId);
      const p = requireProvider();
      return await p.summary(greenhouseId, thresholds);
    },

    /** 历史序列。 */
    async series(u, greenhouseId, metrics, range = {}) {
      await assertScopeRead(u, greenhouseId);
      const p = requireProvider();

      const keys = Array.isArray(metrics)
        ? metrics.filter((m) => METRICS[m])
        : String(metrics || "").split(",").map((s) => s.trim()).filter((m) => METRICS[m]);
      if (!keys.length) fail(`metrics 必须包含至少一个白名单指标：${Object.keys(METRICS).join(" / ")}`);

      // 时间范围限制：防止一次拉全库
      const { from, to } = range;
      if (!from || !to) fail("必须指定 from 与 to（ISO 时间）");
      const f = new Date(from), t = new Date(to);
      if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) fail("from/to 不是合法时间");
      if (t <= f) fail("to 必须晚于 from");
      const maxDays = Number(env.GREENHOUSE_MAX_RANGE_DAYS) || 31;
      if ((t - f) / 86400000 > maxDays) fail(`单次查询不得超过 ${maxDays} 天`);

      return await p.series(greenhouseId, keys, {
        from: f.toISOString(),
        to: t.toISOString(),
        maxPoints: range.limit,
      });
    },

    /** 告警只读摘要。 */
    async alarms(u, greenhouseId, opts = {}) {
      await assertScopeRead(u, greenhouseId);
      return await requireProvider().alarms(greenhouseId, opts);
    },

    /** 照片元数据。 */
    async photos(u, greenhouseId, opts = {}) {
      await assertScopeRead(u, greenhouseId);
      const sign = ({ photoId, greenhouseId: gh, size }) =>
        signPhotoToken({ photoId, greenhouseId: gh, size }, env);
      return await requireProvider().photos(greenhouseId, { ...opts, sign });
    },

    /**
     * 取图。令牌里的 greenhouseId 决定授权，客户端改不动。
     * 这里再做一次权限校验——不能只信令牌，因为令牌可能是在撤销授权前签发的。
     */
    async photoFile(u, token) {
      const payload = verifyPhotoToken(token, env);
      if (!payload) fail("照片链接无效或已过期", 403);
      await assertScopeRead(u, payload.greenhouseId);

      const p = requireProvider();
      const f = await p.photoFile(payload.photoId, { size: payload.size });

      // 访问审计：只记谁看了哪个棚的哪张图，不记完整签名 URL
      try {
        await repo.put("events", {
          id: `ghphoto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          tenant: u.tenant || "park",
          owner: u.id,
          domain: "greenhouse_photo_access",
          status: "ok",
          created_at: new Date().toISOString(),
          action: "view_photo",
          greenhouse_id: payload.greenhouseId,
          photo_id: payload.photoId,
          size: payload.size,
        });
      } catch {
        // 审计失败不阻断看图，但这种情况应该被监控到
      }
      return f;
    },

    /**
     * 问答用：生成"将发送给模型的最小摘要"。
     * 供前端做预览 + 用户确认。**不直接调模型**。
     */
    async contextPreview(u, greenhouseId) {
      const s = await this.summary(u, greenhouseId);
      return {
        summary: s,
        digest: toPromptDigest(s),
        // 指纹：用户确认的是"这一份数据"。提交时服务端重新取数会再算一次，
        // 两者不同就说明中间数据变了，必须在回答里标注。
        fingerprint: summaryFingerprint(s),
        previewed_at: new Date().toISOString(),
        // 明确列出会发送什么、不会发送什么，让用户知道自己在同意什么
        will_send: ["棚名", "数据状态", "采样/接收时间", "指标数值与单位"],
        will_not_send: ["设备编号", "内部 ID", "原始 JSON", "照片"],
      };
    },
  };
}
