/**
 * 角色管理界面验收。
 *
 * 目的：确认用户打开页面能真的看到并操作角色管理，
 * 而不是"接口通了但界面没有"。
 */
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.PREVIEW_URL || "http://42.193.104.148:8765";
const PASS = String(process.env.PREVIEW_PASS || "").trim();
const OUT = "integration/deploy-20261125/shots";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const check = (id, name, ok, detail = "") => {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} [${id}] ${name}${detail ? " — " + detail : ""}`);
};

const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const browser = await chromium.launch({ headless: true, executablePath: EDGE });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
// 禁缓存，否则会拿旧产物
await page.route("**/*", (route) => {
  const h = route.request().headers();
  delete h["if-none-match"];
  delete h["if-modified-since"];
  return route.continue({ headers: { ...h, "cache-control": "no-cache" } });
});

try {
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  const inputs = page.locator("input");
  const n = await inputs.count();
  let filled = false;
  for (let i = 0; i < n; i++) {
    const el = inputs.nth(i);
    const t = await el.getAttribute("type");
    if (t === "password") await el.fill(PASS);
    else if ((t === "text" || !t) && !filled) { await el.fill("demo"); filled = true; }
  }
  await page.locator('button:has-text("登录"), button[type="submit"]').first().click();
  await page.waitForTimeout(4000);

  // 进「组织与权限」
  await page.locator('.wb-sidebar nav button:has-text("组织与权限")').first().click();
  await page.waitForTimeout(3000);

  let t = await page.evaluate(() => document.body.innerText);
  check("U1", "能看到「角色与权限」区块", /角色与权限/.test(t));
  check("U2", "列出 4 个内置角色",
    ["普通员工", "领域专家", "部门管理员", "管理员"].every((x) => t.includes(x)));
  check("U3", "内置角色标注「内置」", /内置/.test(t));
  check("U4", "显示权限点中文名（不是机器码）", /查看全部部门|管理用户/.test(t));
  await page.screenshot({ path: path.join(OUT, "U1-role-list.png"), fullPage: true });

  // 新建角色
  await page.locator('button:has-text("新建角色")').first().click();
  await page.waitForTimeout(800);
  t = await page.evaluate(() => document.body.innerText);
  check("U5", "点「新建角色」展开编辑面板", /角色标识/.test(t));

  await page.locator('input[placeholder*="auditor"]').first().fill("auditor");
  await page.locator('input[placeholder*="只读审计员"]').first().fill("只读审计员");
  // 勾「查看全部部门」
  await page.locator('.perm-check:has-text("查看全部部门")').first().click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, "U2-role-new.png"), fullPage: true });

  await page.locator('.role-editor button:has-text("保存")').first().click();
  await page.waitForTimeout(2500);
  t = await page.evaluate(() => document.body.innerText);
  check("U6", "保存后出现「只读审计员」", /只读审计员/.test(t));
  check("U7", "新角色标注「自定义」", /自定义/.test(t));
  await page.screenshot({ path: path.join(OUT, "U3-role-created.png"), fullPage: true });

  // 尝试改内置角色（应无编辑按钮）
  const builtinEditCount = await page.locator('.role-card.builtin button:has-text("编辑")').count();
  check("U8", "内置角色没有编辑按钮", builtinEditCount === 0, `实际 ${builtinEditCount} 个`);

  // 删除刚建的角色。
  // 注意：删除前有 confirm()。headless 下必须在点击**之前**注册 dialog 处理器，
  // 否则对话框挂着、点击永远等不到返回——测试会超时而不是失败。
  page.on("dialog", (d) => d.accept());
  await page.locator('.role-card:has-text("只读审计员") button:has-text("删除")').first().click();
  await page.waitForTimeout(2500);
  // 断言要看**角色卡片**，不能看整页文本——
  // 成功提示"已删除「只读审计员」"本身就含这五个字，
  // 用整页文本判断会得到假阴性（明明删了却报失败）。
  const remainCards = await page.locator('.role-card:has-text("只读审计员")').count();
  check("U9", "删除后角色卡片消失", remainCards === 0, `剩余 ${remainCards} 张`);
  const okMsg = await page.evaluate(() => {
    const e = document.querySelector(".role-alert.ok");
    return e ? e.innerText : "";
  });
  check("U10", "显示删除成功提示", /已删除/.test(okMsg), okMsg);
  await page.screenshot({ path: path.join(OUT, "U4-role-deleted.png"), fullPage: true });
} catch (e) {
  console.error("脚本异常：", e.message);
} finally {
  await browser.close();
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n界面验收：${pass}/${results.length} 通过`);
for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ [${r.id}] ${r.name} — ${r.detail}`);
fs.writeFileSync(path.join(OUT, "role-ui.json"), JSON.stringify({ pass, total: results.length, results }, null, 1));
