/**
 * 温室只读授权：身份关联 + 逐棚授权 + 照片签名令牌。
 *
 * 设计要点（每一条都是被现实逼出来的，不是教科书照抄）：
 *
 * 1. **不用管理员 token 共享**。上游只读凭据只存在服务端环境变量，
 *    任何情况下不进浏览器、不进 Android、不进日志、不进 Git。
 *
 * 2. **不按用户名/手机号/邮箱自动绑定账号**。同名同姓的人很多，
 *    自动绑定等于把两个人的权限混成一个。必须由已登录的两端会话或管理员显式确认。
 *
 * 3. **逐棚授权在 AI 侧独立建表**。这是权宜之计：温室端 `users` 表没有
 *    company_id、没有逐棚授权（只有四级角色），表达不了"张三只能看 3 号棚"。
 *    等温室端补齐后，AI 侧改为取交集。这个取舍写在 integration/协作清单里。
 *
 * 4. **缓存短时且可撤销**。授权判定结果缓存 60 秒，撤销后最多 60 秒生效；
 *    需要立即生效的场景（如管理员刚撤销）走 forceRefresh。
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

// ───────── 身份关联 ─────────

/**
 * 建立 AI 用户与温室用户的关系。
 *
 * 关键：`greenhouse_user_id` 必须来自**已验证的温室会话**（上游 whoami 返回的 subject），
 * 不能由用户自己填。这里要求调用方传入 `verified_subject`，
 * 且必须与请求体里声明的 id 一致，否则拒绝。
 *
 * @param {object} repo
 * @param {object} actor 当前 AI 用户（管理员才能操作别人的关联）
 * @param {{ai_user_id:string, greenhouse_user_id:string, verified_subject:string, note?:string}} input
 */
export async function linkIdentity(repo, actor, input) {
  if (!isAdmin(actor)) fail("仅管理员可建立账号关联", 403);

  const aiUserId = String(input?.ai_user_id || "").trim();
  const ghUserId = String(input?.greenhouse_user_id || "").trim();
  const verified = String(input?.verified_subject || "").trim();

  if (!aiUserId || !ghUserId) fail("缺少 ai_user_id 或 greenhouse_user_id");
  if (!verified) {
    // 没有经过验证的 subject 就不许关联——这是防"随便填一个 ID 就绑上"的闸门
    fail("必须提供经上游验证的 greenhouse_user_id（verified_subject），不允许手工填写", 409);
  }
  if (verified !== ghUserId) {
    fail("声明的 greenhouse_user_id 与上游验证结果不一致", 409);
  }

  const target = await repo.get("users", aiUserId);
  if (!target) fail("AI 用户不存在", 404);

  const existing = (await repo.list("greenhouse_identities")).find(
    (x) => x.ai_user_id === aiUserId,
  );
  const rec = {
    id: existing?.id || randomUUID(),
    tenant: actor.tenant || "park",
    owner: actor.id,
    domain: "greenhouse_identity",
    status: "active",
    created_at: existing?.created_at || nowIso(),
    updated_at: nowIso(),
    ai_user_id: aiUserId,
    greenhouse_user_id: ghUserId,
    verified_at: nowIso(),
    verified_by: actor.id,
    note: String(input?.note || "").slice(0, 300),
  };
  await repo.put("greenhouse_identities", rec);
  invalidateCache();
  return { ok: true, id: rec.id, ai_user_id: aiUserId, greenhouse_user_id: ghUserId };
}

/** 解除关联。解除后该用户的温室读取立即拒绝。 */
export async function unlinkIdentity(repo, actor, aiUserId) {
  if (!isAdmin(actor) && actor.id !== aiUserId) {
    fail("只能解除自己的关联，或由管理员操作", 403);
  }
  const existing = (await repo.list("greenhouse_identities")).find(
    (x) => x.ai_user_id === aiUserId,
  );
  if (!existing) return { ok: true, removed: 0 };
  await repo.remove("greenhouse_identities", existing.id);
  invalidateCache();
  return { ok: true, removed: 1 };
}

/** 取某 AI 用户已关联的温室身份；未关联返回 null。 */
export async function identityFor(repo, aiUserId) {
  const row = (await repo.list("greenhouse_identities")).find(
    (x) => x.ai_user_id === aiUserId && x.status === "active",
  );
  return row ? { greenhouse_user_id: row.greenhouse_user_id, verified_at: row.verified_at } : null;
}

// ───────── 逐棚授权 ─────────

const grantCache = new Map(); // aiUserId -> {ids:Set|null, until:number}
function invalidateCache() {
  grantCache.clear();
}

/**
 * 授予某 AI 用户对某棚的只读权限。
 * @param {{user_id:string, greenhouse_id:string, note?:string}} input
 */
export async function grantGreenhouse(repo, actor, input) {
  if (!isAdmin(actor)) fail("仅管理员可分配棚权限", 403);

  const userId = String(input?.user_id || "").trim();
  const ghId = String(input?.greenhouse_id || "").trim();
  if (!userId || !ghId) fail("缺少 user_id 或 greenhouse_id");

  const target = await repo.get("users", userId);
  if (!target) fail("用户不存在", 404);

  const all = await repo.list("greenhouse_grants");
  const dup = all.find(
    (g) => g.user_id === userId && g.greenhouse_id === ghId && g.status === "active",
  );
  if (dup) return { ok: true, duplicate: true, id: dup.id };

  const rec = {
    id: randomUUID(),
    tenant: actor.tenant || "park",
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

/** 撤销授权。撤销后最多 GRANT_CACHE_MS 内生效（或立即，见 force）。 */
export async function revokeGreenhouse(repo, actor, grantId) {
  if (!isAdmin(actor)) fail("仅管理员可撤销棚权限", 403);
  const rec = await repo.get("greenhouse_grants", grantId);
  if (!rec) fail("授权记录不存在", 404);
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

  const cached = grantCache.get(u.id);
  if (!force && cached && cached.until > Date.now()) return cached.ids;

  const rows = (await repo.list("greenhouse_grants")).filter(
    (g) => g.user_id === u.id && g.status === "active",
  );
  const ids = new Set(rows.map((g) => g.greenhouse_id));
  grantCache.set(u.id, { ids, until: Date.now() + GRANT_CACHE_MS });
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

/** 列出当前用户的授权记录（自己看自己的，管理员看全部）。 */
export async function listGrants(repo, actor, { userId } = {}) {
  const all = await repo.list("greenhouse_grants");
  if (isAdmin(actor)) {
    return userId ? all.filter((g) => g.user_id === userId) : all;
  }
  return all.filter((g) => g.user_id === actor.id);
}

// ───────── 照片签名令牌 ─────────
//
// 为什么需要：照片按 id 取。如果前端只拿到 photo_id，改一个数字就能试别人的图。
// 用服务端签名把 (photoId, greenhouseId, size, 过期时间) 绑在一起，
// 取图时凭令牌里的 greenhouseId 做授权校验，客户端改不动。

let ephemeralSecret = null;
function photoSecret(env) {
  const configured = String(env?.GREENHOUSE_PHOTO_SECRET || "").trim();
  if (configured) return { key: configured, ephemeral: false };
  // 没配就用进程随机密钥：至少不可伪造，代价是重启后旧链接失效（前端刷新即可）。
  // 绝不用硬编码默认值——那等于把签名算法公开成"谁都能算"。
  if (!ephemeralSecret) ephemeralSecret = randomBytes(32).toString("hex");
  return { key: ephemeralSecret, ephemeral: true };
}

const b64u = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDecode = (s) =>
  Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function signPhotoToken({ photoId, greenhouseId, size }, env, ttlSeconds = 3600) {
  const id = String(photoId || "").trim();
  if (!id) return null;
  const payload = {
    p: id.slice(0, 120),
    g: String(greenhouseId || "").slice(0, 120),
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
