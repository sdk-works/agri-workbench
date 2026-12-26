/**
 * 温室只读授权：身份关联 + 逐棚授权 + 照片签名令牌。
 *
 * 三条不可让步的约束：
 *
 * 1. **身份关联必须由上游验证，不能靠字符串相等**。
 *    早期版本让调用方传 `verified_subject` 并与 `greenhouse_user_id` 比对——
 *    这等于「你说是 A，我也说是 A，那就是 A」，管理员可以随便填两个相同的值通过。
 *    现在改为：调用方必须提供**温室平台的用户会话令牌**，服务端拿它去调上游 whoami，
 *    由上游返回真实 subject。只有上游签发的令牌才能通过，客户端伪造不了。
 *    上游若还没有这个能力，就明确拒绝（fail closed），不退回字符串比对。
 *
 * 2. **租户隔离必须在每个读写路径上**。授权记录、身份关联、撤销、缓存、照片令牌
 *    全部带 tenant。单公司试用时看不出问题，多客户共用就会串权限。
 *
 * 3. **不用管理员 token 共享**。上游只读凭据只存在服务端环境变量，
 *    不进浏览器、不进 Android、不进日志、不进 Git。
 *
 * 4. **缓存短时且可撤销**，键里带 tenant，撤销后立即失效。
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";

const fail = (message, status = 400) => {
  // 必须 throw。写成 `=> Object.assign(...)` 只构造不抛，会让所有权限判断静默失效。
  throw Object.assign(Error(message), { status });
};

const nowIso = () => new Date().toISOString();

/** 授权缓存时长（毫秒）。撤销后最多这么久生效。 */
export const GRANT_CACHE_MS = 60_000;

const tenantOf = (u) => String(u?.tenant || "park");

// ───────── 身份关联 ─────────

/**
 * 建立 AI 用户与温室用户的关联。
 *
 * **验证方式**：调用方提供温室平台的用户会话令牌（`greenhouse_session_token`），
 * 服务端用它调上游 whoami，由上游返回真实 subject。
 * 服务令牌（GREENHOUSE_UPSTREAM_TOKEN）**不能**用于验证用户身份——
 * 那等于服务自己证明自己。
 *
 * @param {object} repo
 * @param {object} actor 当前 AI 用户（管理员才能操作别人的关联）
 * @param {object} provider 上游 provider，需实现 whoamiWithUserToken
 * @param {{ai_user_id:string, greenhouse_session_token:string, note?:string}} input
 */
export async function linkIdentity(repo, actor, provider, input) {
  if (!isAdmin(actor)) fail("仅管理员可建立账号关联", 403);

  const tenant = tenantOf(actor);
  const aiUserId = String(input?.ai_user_id || "").trim();
  const userToken = String(input?.greenhouse_session_token || "").trim();

  if (!aiUserId) fail("缺少 ai_user_id");
  if (!userToken) {
    fail(
      "必须提供温室平台的用户会话令牌：账号关联要由温室平台验证身份，" +
        "不能只填一个用户 ID。请在温室平台登录后复制会话令牌再提交。",
      409,
    );
  }

  // 目标用户必须在**本租户**内
  const target = await repo.get("users", aiUserId);
  if (!target || target.tenant !== tenant) fail("AI 用户不存在", 404);

  // 上游验证：只有温室平台能签发有效令牌，所以这一步无法伪造
  if (typeof provider?.whoamiWithUserToken !== "function") {
    fail(
      "上游未提供用户身份校验接口，暂时无法建立可信关联。" +
        "请温室平台先提供用用户令牌查询身份的只读接口。",
      503,
    );
  }
  let me;
  try {
    me = await provider.whoamiWithUserToken(userToken);
  } catch (e) {
    // 令牌无效/过期/上游不可用：都不能当成"验证通过"
    fail(`温室平台未能确认该用户身份：${String(e?.message || e).slice(0, 160)}`, 409);
  }
  const subject = String(me?.subject || "").trim();
  if (!subject) fail("温室平台返回的身份信息缺少 subject，无法关联", 502);

  // 保存上游声明的棚范围快照。
  // 为什么必须存：读取时手上只有服务令牌，没有用户令牌，没法再问一次"这个用户能看哪些棚"。
  // 所以在建立关联时把上游的答案记下来，读取时用它约束范围。
  // 快照会过期（见 IDENTITY_TTL_MS），过期后必须重新验证，不能用旧权限继续读。
  //
  // **必须原样保留上游的 scope_complete 三态**：
  //   true / false / undefined 含义不同，用 `!== false` 会把 undefined 和 false
  //   都压成 true，导致"上游说不支持过滤 + 空列表"被当成"范围为空"，
  //   用户绑定成功却看不到任何棚。判定逻辑见 resolveScopeComplete()。
  const upstreamScope = Array.isArray(me.greenhouse_ids) ? me.greenhouse_ids.map(String) : [];
  const scopeDeclared = typeof me.scope_complete === "boolean" ? me.scope_complete : null;

  // 同一温室账号不能同时绑到多个 AI 账号（否则权限边界会重叠）
  const all = await repo.list("greenhouse_identities", { tenant });
  const takenBy = all.find(
    (x) => x.greenhouse_user_id === subject && x.ai_user_id !== aiUserId,
  );
  if (takenBy) {
    fail("该温室账号已关联到另一个 AI 账号，请先解除原关联", 409);
  }

  const existing = all.find((x) => x.ai_user_id === aiUserId);
  const rec = {
    id: existing?.id || randomUUID(),
    tenant,
    owner: actor.id,
    domain: "greenhouse_identity",
    status: "active",
    created_at: existing?.created_at || nowIso(),
    updated_at: nowIso(),
    ai_user_id: aiUserId,
    greenhouse_user_id: subject,
    // 上游声明的棚范围快照 + 过滤能力三态（null 表示上游没声明）
    upstream_greenhouse_ids: upstreamScope,
    upstream_scope_complete: scopeDeclared,
    // 记录"怎么验证的"，事后可审计。不是"谁声称的"。
    verified_by: "upstream_whoami",
    verified_at: nowIso(),
    verified_actor: actor.id,
    note: String(input?.note || "").slice(0, 300),
  };
  await repo.put("greenhouse_identities", rec);
  invalidateCache();
  return {
    ok: true,
    id: rec.id,
    ai_user_id: aiUserId,
    greenhouse_user_id: subject,
    verified_by: rec.verified_by,
  };
}

/** 解除关联。解除后该用户的温室读取立即拒绝。 */
export async function unlinkIdentity(repo, actor, aiUserId) {
  const tenant = tenantOf(actor);
  if (!isAdmin(actor) && actor.id !== aiUserId) {
    fail("只能解除自己的关联，或由管理员操作", 403);
  }
  const existing = (await repo.list("greenhouse_identities", { tenant })).find(
    (x) => x.ai_user_id === aiUserId,
  );
  if (!existing) return { ok: true, removed: 0 };
  await repo.remove("greenhouse_identities", existing.id);
  invalidateCache();
  return { ok: true, removed: 1 };
}

/**
 * 身份快照的有效期。超过后必须重新验证，不能拿旧权限继续读。
 * 默认 24 小时：够一天班用，又不至于让离职/调岗的人长期留着权限。
 */
export const IDENTITY_TTL_MS =
  Number(globalThis.process?.env?.GREENHOUSE_IDENTITY_TTL_HOURS || 24) * 3600_000;

/**
 * 取某 AI 用户已关联的温室身份；未关联返回 null。租户内查。
 *
 * 返回值里带 `stale`：过期后调用方必须拒绝读取，而不是继续用旧快照。
 * 这是"授权缓存应短时且可撤销"的落点——撤销靠 unlinkIdentity，时效靠这个 TTL。
 */
export async function identityFor(repo, u, { now = Date.now() } = {}) {
  const tenant = tenantOf(u);
  const row = (await repo.list("greenhouse_identities", { tenant })).find(
    (x) => x.ai_user_id === u.id && x.status === "active",
  );
  if (!row) return null;
  const verifiedMs = Date.parse(row.verified_at || "");
  const ageMs = Number.isNaN(verifiedMs) ? Infinity : now - verifiedMs;
  return {
    greenhouse_user_id: row.greenhouse_user_id,
    verified_at: row.verified_at,
    verified_by: row.verified_by,
    upstream_greenhouse_ids: Array.isArray(row.upstream_greenhouse_ids)
      ? row.upstream_greenhouse_ids
      : [],
    // 三态原样返回：true / false / null(未声明)。
    // 不要在这里做 `!== false` 的归一化——那会把"未声明"误判成"已完整"。
    upstream_scope_complete:
      typeof row.upstream_scope_complete === "boolean" ? row.upstream_scope_complete : null,
    stale: ageMs > IDENTITY_TTL_MS,
    age_hours: Number.isNaN(ageMs) ? null : Math.round(ageMs / 3600_000),
  };
}

// ───────── 逐棚授权 ─────────

// 缓存键必须带 tenant 且无分隔符歧义：
// 用 `${tenant}:${userId}` 会让 tenant="a:1"/user="b" 与 tenant="a"/user="1:b" 撞键。
const grantCacheKey = (tenant, userId) => JSON.stringify([String(tenant), String(userId)]);
const grantCache = new Map(); // grantCacheKey -> {ids:Set|null, until:number}
function invalidateCache() {
  grantCache.clear();
}

/**
 * 授予某 AI 用户对某棚的只读权限。
 * @param {{user_id:string, greenhouse_id:string, note?:string}} input
 */
export async function grantGreenhouse(repo, actor, input) {
  if (!isAdmin(actor)) fail("仅管理员可分配棚权限", 403);

  const tenant = tenantOf(actor);
  const userId = String(input?.user_id || "").trim();
  const ghId = String(input?.greenhouse_id || "").trim();
  if (!userId || !ghId) fail("缺少 user_id 或 greenhouse_id");

  // 目标用户必须在本租户内，否则等于跨公司授权
  const target = await repo.get("users", userId);
  if (!target || target.tenant !== tenant) fail("用户不存在", 404);

  const all = await repo.list("greenhouse_grants", { tenant });
  const dup = all.find(
    (g) => g.user_id === userId && g.greenhouse_id === ghId && g.status === "active",
  );
  if (dup) return { ok: true, duplicate: true, id: dup.id };

  const rec = {
    id: randomUUID(),
    tenant,
    owner: userId,
    domain: "greenhouse_grant",
    status: "active",
    created_at: nowIso(),
    user_id: userId,
    greenhouse_id: ghId,
    granted_by: actor.id,
    granted_at: nowIso(),
    note: String(input?.note || "").slice(0, 300),
  };
  await repo.put("greenhouse_grants", rec);
  invalidateCache();
  return { ok: true, id: rec.id, user_id: userId, greenhouse_id: ghId };
}

/** 撤销授权。撤销后立即失效（清缓存）。 */
export async function revokeGreenhouse(repo, actor, grantId) {
  if (!isAdmin(actor)) fail("仅管理员可撤销棚权限", 403);
  const tenant = tenantOf(actor);
  const rec = await repo.get("greenhouse_grants", grantId);
  // 记录必须属于本租户，否则等于能删别家的授权
  if (!rec || rec.tenant !== tenant) fail("授权记录不存在", 404);
  await repo.remove("greenhouse_grants", grantId);
  invalidateCache();
  return { ok: true, revoked: grantId };
}

/**
 * 计算某用户可访问的棚集合。
 * @returns {Promise<Set<string>|null>} null 表示"不限"（仅管理员）
 */
export async function accessibleGreenhouses(repo, u, { force = false } = {}) {
  if (!u?.id) return new Set();
  // 管理员不限；普通用户只看授权表
  if (isAdmin(u) || u.scope_all === true) return null;

  const tenant = tenantOf(u);
  const key = grantCacheKey(tenant, u.id);
  const cached = grantCache.get(key);
  if (!force && cached && cached.until > Date.now()) return cached.ids;

  const rows = (await repo.list("greenhouse_grants", { tenant })).filter(
    (g) => g.user_id === u.id && g.status === "active",
  );
  const ids = new Set(rows.map((g) => g.greenhouse_id));
  grantCache.set(key, { ids, until: Date.now() + GRANT_CACHE_MS });
  return ids;
}

/**
 * 断言用户能看某棚。不能看就 403——**与"棚不存在"返回同一个响应**，
 * 不通过状态码区分，避免探测出"这个棚存在但你没权限"。
 */
export async function assertCanRead(repo, u, greenhouseId) {
  const allowed = await accessibleGreenhouses(repo, u);
  if (allowed === null) return true; // 管理员
  if (!greenhouseId || !allowed.has(String(greenhouseId))) {
    fail("无权访问该棚区", 403);
  }
  return true;
}

/** 列出当前用户的授权记录（自己看自己的，管理员看全部）。租户内。 */
export async function listGrants(repo, actor, { userId } = {}) {
  const tenant = tenantOf(actor);
  const all = await repo.list("greenhouse_grants", { tenant });
  if (isAdmin(actor)) {
    return userId ? all.filter((g) => g.user_id === userId) : all;
  }
  return all.filter((g) => g.user_id === actor.id);
}

// ───────── 照片签名令牌 ─────────
//
// 照片按 id 取。如果前端只拿到 photo_id，改一个数字就能试别人的图。
// 用服务端签名把 (photoId, greenhouseId, size, tenant, 过期) 绑在一起，
// 取图时凭令牌里的 greenhouseId + tenant 做授权校验，客户端改不动。
// **tenant 必须进令牌**：否则 A 公司的令牌在 B 公司同样能过签名校验。

let ephemeralSecret = null;
function photoSecret(env) {
  const configured = String(env?.GREENHOUSE_PHOTO_SECRET || "").trim();
  if (configured) return { key: configured, ephemeral: false };
  if (!ephemeralSecret) ephemeralSecret = randomBytes(32).toString("hex");
  return { key: ephemeralSecret, ephemeral: true };
}

const b64u = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDecode = (s) =>
  Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function signPhotoToken({ photoId, greenhouseId, size, tenant }, env, ttlSeconds = 3600) {
  const id = String(photoId || "").trim();
  if (!id) return null;
  const payload = {
    p: id.slice(0, 120),
    g: String(greenhouseId || "").slice(0, 120),
    t: String(tenant || "").slice(0, 60),
    s: size === "full" ? "full" : "thumb",
    e: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = b64u(JSON.stringify(payload));
  const { key } = photoSecret(env);
  const mac = b64u(createHmac("sha256", key).update(body).digest()).slice(0, 32);
  return `${body}.${mac}`;
}

export function verifyPhotoToken(token, env) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return null;
  const [body, mac] = parts;
  const { key } = photoSecret(env);
  const expect = b64u(createHmac("sha256", key).update(body).digest()).slice(0, 32);
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let payload;
  try {
    payload = JSON.parse(b64uDecode(body).toString("utf8"));
  } catch {
    return null;
  }
  if (!payload?.p || typeof payload.e !== "number") return null;
  if (payload.e < Math.floor(Date.now() / 1000)) return null; // 过期
  return {
    photoId: String(payload.p).slice(0, 120),
    greenhouseId: String(payload.g || "").slice(0, 120),
    tenant: String(payload.t || "").slice(0, 60),
    size: payload.s === "full" ? "full" : "thumb",
  };
}

export function photoTokenStatus(env) {
  const { ephemeral } = photoSecret(env);
  return {
    ephemeral,
    note: ephemeral
      ? "未配置 GREENHOUSE_PHOTO_SECRET，使用进程临时密钥：重启后旧照片链接失效"
      : "使用配置密钥",
  };
}

// ───────── 角色 ─────────

export function isAdmin(u) {
  return u?.role === "admin";
}
