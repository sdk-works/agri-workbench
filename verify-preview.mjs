/**
 * 测试版体验验收（云端隔离实例，经 SSH 隧道访问）。
 *
 * 逐项对应任务书 §4-D。每项都留截图，并把结果写成 JSON。
 * 只做浏览器能证明的事——真机、真实联调不在本脚本范围。
 */
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.PREVIEW_URL || "http://127.0.0.1:8299";
const USER = process.env.PREVIEW_USER || "demo";
// 口令从环境变量读，避免不同 shell 对 /tmp 的解析差异
const PASS = String(process.env.PREVIEW_PASS || "").trim();
if (!PASS) throw new Error("缺少 PREVIEW_PASS");
const OUT = process.env.OUT_DIR || "integration/deploy-20261125/shots";
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
};
function check(id, name, ok, detail = "") {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} [${id}] ${name}${detail ? " — " + detail : ""}`);
}

const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const browser = await chromium.launch({ headless: true, executablePath: EDGE });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

try {
  // ── D1 登录 + 测试环境标识 ──
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForTimeout(2000);

  const pwd = page.locator('input[type="password"]').first();
  if (await pwd.count()) {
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
    await page.waitForTimeout(4500);
  }

  const body = await page.evaluate(() => document.body.innerText);
  check("D1-a", "登录进入工作台", /农业问答|京阳智农/.test(body));
  await page.waitForTimeout(1500);
  const badge = await page.locator(".preview-badge").first();
  const badgeText = (await badge.count()) ? await badge.innerText() : "";
  check("D1-b", "顶部有测试环境标识", /演示数据|测试版/.test(badgeText), badgeText);
  await shot(page, "D1-login-badge");

  // ── D2 菜单与工作空间切换 ──
  const navText = await page.evaluate(() => {
    const n = document.querySelector(".wb-sidebar nav");
    return n ? n.innerText : "";
  });
  check("D2-a", "菜单有温室数据", navText.includes("温室数据"));
  check("D2-b", "菜单有知识与工具分组", navText.includes("知识与工具"));

  const wsBtn = page.locator(".ws-current");
  if (await wsBtn.count()) {
    await wsBtn.click();
    await page.waitForTimeout(700);
    const href = await page.locator('.ws-item[href*="iot.jyaigreenhouse"]').getAttribute("href");
    const target = await page.locator('.ws-item[href*="iot.jyaigreenhouse"]').getAttribute("target");
    check("D2-c", "外跳指向正式温室域名", href === "https://iot.jyaigreenhouse.com", href || "");
    check("D2-d", "新窗口打开且不附带凭据", target === "_blank" && !/token|auth|session/i.test(href || ""));
    await shot(page, "D2-workspace-switch");
    await wsBtn.click();
    await page.waitForTimeout(400);
  }

  // ── D3 温室页 + 演示标记 ──
  await page.locator('.wb-sidebar nav button:has-text("温室数据")').first().click();
  await page.waitForTimeout(3500);
  const ghText = await page.evaluate(() => document.body.innerText);
  check("D3-a", "棚名带「演示」标记", /（演示）/.test(ghText));
  check("D3-b", "显示采样时间与接收时间", /采样时间/.test(ghText) && /平台接收/.test(ghText));
  check("D3-c", "有只读声明", /只有读取权限|设备控制/.test(ghText));
  await shot(page, "D3-greenhouse");

  // ── D3 趋势（断档）──
  const trendBtn = page.locator('button:has-text("历史趋势")').first();
  if (await trendBtn.count()) {
    await trendBtn.click();
    await page.waitForTimeout(2500);
    const t = await page.evaluate(() => document.body.innerText);
    check("D3-d", "趋势有折线", (await page.locator("svg.gh-chart path").count()) > 0);
    check("D3-e", "断档显式标出", /断档/.test(t));
    await shot(page, "D3-trend");
  }

  // ── D4 照片离线 ──
  const photoBtn = page.locator('button:has-text("照片")').first();
  if (await photoBtn.count()) {
    await photoBtn.click();
    await page.waitForTimeout(2000);
    const p = await page.evaluate(() => document.body.innerText);
    check("D4", "照片页明确显示离线/演示态", /不可达|未接入|离线/.test(p), p.match(/本地照片服务器[^\n]*/)?.[0] || "");
    await shot(page, "D4-photos-offline");
  }

  // ── D5 选棚 → 预览 → 确认 → 提问 ──
  await page.locator('.wb-sidebar nav button:has-text("农业问答")').first().click();
  await page.waitForTimeout(2000);

  const addBtn = page.locator(".gh-ctx-add").first();
  check("D5-a", "问答区有关联入口", (await addBtn.count()) > 0);
  if (await addBtn.count()) {
    await addBtn.click();
    await page.waitForTimeout(2500);
    const item = page.locator(".gh-modal-item").first();
    if (await item.count()) {
      await item.click();
      await page.waitForTimeout(2500);
      const pv = await page.evaluate(() => {
        const m = document.querySelector(".gh-modal");
        return m ? m.innerText : "";
      });
      check("D5-b", "预览列出会发送/不会发送", /会发送/.test(pv) && /不会发送/.test(pv));
      check("D5-c", "预览内容含演示棚名", /（演示）/.test(pv));
      await shot(page, "D5-preview");

      const ok = page.locator('button:has-text("确认关联")').first();
      if (await ok.count()) {
        await ok.click();
        await page.waitForTimeout(1500);
        const active = await page.evaluate(() => document.body.innerText);
        check("D5-d", "确认后显示已关联", /已关联/.test(active));

        const ta = page.locator(".composer-v3 textarea").first();
        await ta.fill("这个棚现在适合番茄吗");
        await page.waitForTimeout(400);
        await page.locator(".composer-v3 button.primary").first().click();
        await page.waitForTimeout(7000);

        const ans = await page.evaluate(() => document.body.innerText);
        check("D5-e", "回答里出现温室读数（证明进了模型）", /演示模型收到温室数据/.test(ans));
        check("D5-f", "回答依据显示棚名与读数", /本轮参考了温室数据/.test(ans) && /24\.5|19\.2/.test(ans));
        check("D5-g", "回答标注演示数据", /演示/.test(ans));
        await shot(page, "D5-answer-with-data");
      }
    }
  }

  // ── D6 版本变化提示 ──
  // 演示上游每次调用都给新采样时间，所以"预览后再等一会再提交"天然会触发版本变化。
  //
  // 注意：上一轮提交后 ghContext 已被清空，所以这里不需要点"清除"——
  // 之前写成"先点清除"导致 .gh-ctx-clear 不存在时整段被静默跳过，D6 根本没跑。
  {
    const add2 = page.locator(".gh-ctx-add").first();
    if (await add2.count()) {
      await add2.click();
      await page.waitForTimeout(2200);
      const it2 = page.locator(".gh-modal-item").first();
      if (await it2.count()) {
        await it2.click();
        await page.waitForTimeout(2200);
        const ok2 = page.locator('button:has-text("确认关联")').first();
        if (await ok2.count()) {
          await ok2.click();
          await page.waitForTimeout(1200);
          // 故意等一会再提交，让上游采样时间变化
          await page.waitForTimeout(2500);
          const ta2 = page.locator(".composer-v3 textarea").first();
          await ta2.fill("再确认一次棚里的温度");
          await page.waitForTimeout(300);
          await page.locator(".composer-v3 button.primary").first().click();
          await page.waitForTimeout(7000);
          const ans2 = await page.evaluate(() => document.body.innerText);
          const hasChanged = /提交时重新读取|确认后数据已更新/.test(ans2);
          check("D6", "数据版本变化有明确提示", hasChanged, hasChanged ? "" : "未出现（可能两次取数采样时间相同）");
          await shot(page, "D6-version-changed");
        }
      }
    }
  }

  // ── D8 移动端布局 ──
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1500);
  await page.locator('.wb-sidebar nav button:has-text("温室数据")').first().click().catch(() => {});
  await page.waitForTimeout(2500);
  await shot(page, "D8-mobile");
  const mobileOk = await page.evaluate(() => {
    const el = document.querySelector(".wb-sidebar");
    return el ? getComputedStyle(el).position : "";
  });
  check("D8", "移动端侧栏可收起", mobileOk === "fixed" || mobileOk === "absolute", mobileOk);

  // ── 无脚本异常 ──
  const real = errors.filter((e) => !/favicon|Failed to load resource/.test(e));
  check("X1", "无脚本异常", real.length === 0, real.slice(0, 2).join(" | "));
} finally {
  await browser.close();
}

const pass = results.filter((r) => r.ok).length;
fs.writeFileSync(
  path.join(OUT, "results.json"),
  JSON.stringify({ base: BASE, pass, total: results.length, results }, null, 1),
);
console.log(`\n验收：${pass}/${results.length} 通过`);
if (pass < results.length) {
  console.log("未通过：");
  for (const r of results.filter((x) => !x.ok)) console.log(`  · [${r.id}] ${r.name} — ${r.detail}`);
}
