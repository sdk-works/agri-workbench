/**
 * 四种拒绝态的页面验收（任务书 §4-D 第 7 项）。
 *
 * 上一轮报告把这项标为"部分完成"——集成测试覆盖了，但页面没截图。
 * 这个脚本补上：用测试版的状态开关造出每种状态，截图记录页面实际长什么样。
 *
 * 关键点：拒绝态由**真实的权限代码**产生，不是前端假造。
 * 开关只改变上游替身返回什么 / 身份记录是什么状态，判定逻辑一行没动。
 */
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.PREVIEW_URL || "http://42.193.104.148:8765";
const PASS = String(process.env.PREVIEW_PASS || "").trim();
// 必须用**普通用户**登录：管理员在 resolveScope 里被 isAdmin 直接放行，
// 四种拒绝态对管理员永远不会出现。
const USER = process.env.PREVIEW_USER || "viewer";
const OUT = process.env.OUT_DIR || "integration/deploy-20261125/shots";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const check = (id, name, ok, detail = "") => {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} [${id}] ${name}${detail ? " — " + detail : ""}`);
};

async function setMode(mode) {
  const r = await fetch(`${BASE}/preview-simulate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!r.ok) throw new Error(`切换 ${mode} 失败: ${r.status}`);
  return r.json();
}

const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const browser = await chromium.launch({ headless: true, executablePath: EDGE });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
// 禁缓存：否则重新部署后浏览器还拿旧的 index-*.js，
// 看起来像"改了没生效"，实际是加载了旧产物。
await page.route("**/*", (route) => {
  const h = route.request().headers();
  delete h["if-none-match"];
  delete h["if-modified-since"];
  return route.continue({ headers: { ...h, "cache-control": "no-cache", pragma: "no-cache" } });
});

async function login() {
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  const inputs = page.locator("input");
  const n = await inputs.count();
  let filled = false;
  for (let i = 0; i < n; i++) {
    const el = inputs.nth(i);
    const t = await el.getAttribute("type");
    if (t === "password") await el.fill(PASS);
    else if ((t === "text" || !t) && !filled) { await el.fill(USER); filled = true; }
  }
  await page.locator('button:has-text("登录"), button[type="submit"]').first().click();
  await page.waitForTimeout(4000);
}

async function openGreenhouse() {
  await page.locator('.wb-sidebar nav button:has-text("温室数据")').first().click();
  await page.waitForTimeout(3500);
}

try {
  await login();
  // 前置：确认登录的是普通用户，否则后面四种拒绝态都不会出现，
  // 会把"管理员豁免"误判成"拒绝态失效"。
  const roleText = await page.evaluate(() => document.body.innerText);
  const isAdmin = /管理员/.test(roleText) && !/演示普通用户/.test(roleText);
  check("R0", "登录身份是普通用户（非管理员）", !isAdmin, isAdmin ? "仍是管理员，拒绝态不会出现" : "普通用户");

  // ── 状态 A：未绑定身份 ──
  await setMode("no_identity");
  await openGreenhouse();
  let t = await page.evaluate(() => document.body.innerText);
  check(
    "R1",
    "未绑定身份：显示「尚未关联温室账号」",
    /尚未关联温室账号/.test(t),
    t.match(/尚未关联温室账号[^\n]*/)?.[0] || "",
  );
  check("R1-b", "未绑定身份：不显示任何棚数据", !/（演示）/.test(t));
  await page.screenshot({ path: path.join(OUT, "R1-no-identity.png") });

  // ── 状态 B：身份已过期 ──
  await setMode("identity_stale");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(3000);
  await openGreenhouse();
  t = await page.evaluate(() => document.body.innerText);
  check(
    "R2",
    "身份过期：显示「关联已过期，请重新绑定」",
    /已过期/.test(t),
    t.match(/[^\n]*已过期[^\n]*/)?.[0] || "",
  );
  check("R2-b", "身份过期：不显示任何棚数据", !/（演示）/.test(t));
  await page.screenshot({ path: path.join(OUT, "R2-identity-stale.png") });

  // ── 状态 C：scope_complete 缺失（契约违规）──
  await setMode("scope_undeclared");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(3000);
  await openGreenhouse();
  t = await page.evaluate(() => document.body.innerText);
  check(
    "R3",
    "scope 未声明：提示温室平台未返回该字段",
    /未返回.*scope_complete|scope_complete.*未返回|未声明/.test(t),
    t.match(/[^\n]*scope_complete[^\n]*/)?.[0] || "",
  );
  check("R3-b", "scope 未声明：不显示任何棚数据", !/（演示）/.test(t));
  await page.screenshot({ path: path.join(OUT, "R3-scope-undeclared.png") });

  // ── 状态 D：上游不可达 ──
  await setMode("upstream_down");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(3500);
  await openGreenhouse();
  t = await page.evaluate(() => document.body.innerText);
  check(
    "R4",
    "上游不可达：显示「已配置但连不上」而非假装有数据",
    /连不上|不可达|unreachable|未接通/.test(t),
    t.match(/[^\n]*(连不上|不可达|未接通)[^\n]*/)?.[0] || "",
  );
  check("R4-b", "上游不可达：不显示任何棚数据", !/（演示）/.test(t));
  await page.screenshot({ path: path.join(OUT, "R4-upstream-down.png") });

  // ── 恢复 ──
  // 注意：连通性探测有 60 秒缓存。刚经历 upstream_down，缓存里还是"连不上"，
  // 立刻刷新会看到旧结论。所以先强制重探（?force=1），再验证。
  await setMode(null);
  // 在**页面上下文**里强制重探（带 cookie）；直接 fetch 没带会话会 401。
  await page.evaluate(async () => {
    await fetch("/api/v2/greenhouse-status?force=1", { credentials: "same-origin" }).catch(() => {});
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(3000);
  await openGreenhouse();
  await page.waitForTimeout(2000);
  t = await page.evaluate(() => document.body.innerText);
  check("R5", "恢复后能正常看到棚数据", /（演示）/.test(t), /（演示）/.test(t) ? "" : "可能仍在探测缓存期");
  await page.screenshot({ path: path.join(OUT, "R5-restored.png") });
} finally {
  await browser.close();
  await setMode(null).catch(() => {});
}

const pass = results.filter((r) => r.ok).length;
fs.writeFileSync(
  path.join(OUT, "reject-states.json"),
  JSON.stringify({ pass, total: results.length, results }, null, 1),
);
console.log(`\n拒绝态验收：${pass}/${results.length} 通过`);
for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ [${r.id}] ${r.name} — ${r.detail}`);
