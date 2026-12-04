/** 移动端适配检查：iPhone 尺寸视口渲染大厅/设置/房间页，检查是否存在横向溢出。 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import {
  ADMIN_PASS,
  ADMIN_USER,
  browserLaunchArgs,
  findSystemBrowser,
  repoRoot,
  resolveViteBin,
} from "./room-api.ts";

const BACKEND_PORT = 8950;
const WEB_PORT = 5950;
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

async function waitHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error(`等待超时: ${url}`);
}

async function diagnose(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const offenders: string[] = [];
    const vw = doc.clientWidth;
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width > vw + 1 || r.right > vw + 1) {
        const desc = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.split(" ")[0]}` : ""} w=${Math.round(r.width)} right=${Math.round(r.right)}`;
        if (!offenders.includes(desc)) offenders.push(desc);
      }
    }
    return {
      vw,
      scrollW: doc.scrollWidth,
      overflow: doc.scrollWidth > vw + 1,
      offenders: offenders.slice(0, 12),
    };
  });
  console.log(`\n[${label}] vw=${metrics.vw} scrollWidth=${metrics.scrollW} 横向溢出=${metrics.overflow}`);
  for (const o of metrics.offenders) console.log(`   溢出元素: ${o}`);
  if (metrics.overflow) failures++;
}

async function waitSyncConnected(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const s = (window as unknown as { __sync?: { sample: () => { connected: boolean } } }).__sync;
      return Boolean(s && s.sample().connected);
    },
    { timeout: 15_000 },
  );
}

async function maybeShot(page: Page, name: string): Promise<void> {
  if (process.env.SAVE_SCREENSHOTS !== "1") return;
  await page.screenshot({ path: path.join(tmpdir(), `syncframe-${name}.png`), fullPage: false });
}

async function main(): Promise<void> {
  console.log("\n=== 移动端适配检查（390x844）===");
  const dataDir = path.join(tmpdir(), `syncframe-mobile-${Date.now()}`);
  const server = spawn(process.execPath, ["--import", "tsx", "apps/server/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SERVER_PORT: String(BACKEND_PORT),
      DATA_DIR: dataDir,
      ADMIN_USERNAME: ADMIN_USER,
      ADMIN_PASSWORD: ADMIN_PASS,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr?.on("data", (d) => process.stderr.write(d));
  children.push(server);

  const vite = spawn(process.execPath, [resolveViteBin(), "--port", String(WEB_PORT), "--strictPort"], {
    cwd: path.join(repoRoot, "apps/web"),
    env: { ...process.env, SYNC_BACKEND_PORT: String(BACKEND_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  vite.stderr?.on("data", (d) => process.stderr.write(d));
  children.push(vite);

  const browser = await chromium.launch({
    executablePath: findSystemBrowser(),
    headless: true,
    args: browserLaunchArgs(),
  });
  try {
    await waitHttp(`http://localhost:${BACKEND_PORT}/api/health`);
    await waitHttp(`http://localhost:${WEB_PORT}/lobby.html`);

    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    const page = await ctx.newPage();
    const web = `http://localhost:${WEB_PORT}`;

    // 大厅页 + 登录弹窗
    await page.goto(`${web}/lobby.html`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "创建房间" }).first().waitFor({ timeout: 15_000 });
    await maybeShot(page, "m-lobby");
    await diagnose(page, "大厅");

    await page.getByRole("button", { name: "登录", exact: true }).click();
    const authDialog = page.getByRole("dialog");
    await authDialog.getByRole("heading", { name: "登录" }).waitFor();
    await maybeShot(page, "m-lobby-login");
    await diagnose(page, "大厅-登录弹窗");

    // 登录管理员并检查账户设置页（视频源管理）
    await authDialog.getByLabel("用户名").fill(ADMIN_USER);
    await authDialog.getByLabel("密码").fill(ADMIN_PASS);
    await authDialog.getByRole("button", { name: "登录", exact: true }).click();
    await page.getByRole("button", { name: ADMIN_USER }).waitFor({ timeout: 10_000 });

    await page.getByRole("button", { name: ADMIN_USER }).click();
    await page.getByRole("menuitem", { name: "账户设置" }).click();
    await page.waitForURL(/settings\.html/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "视频源", exact: true }).waitFor({ timeout: 10_000 });
    await maybeShot(page, "m-settings");
    await diagnose(page, "账户设置页-视频源");

    // 返回大厅并创建房间
    await page.getByRole("button", { name: "← 返回大厅" }).click();
    await page.waitForURL(/lobby\.html/, { timeout: 10_000 });
    await page.getByRole("main").getByRole("button", { name: "创建房间" }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel(/房间名/).fill("移动端房主");
    await createDialog.getByRole("button", { name: "创建房间" }).click();
    await page.waitForURL(/room\.html\?room=/, { timeout: 30_000 });
    await waitSyncConnected(page);
    await maybeShot(page, "m-room-host");
    await diagnose(page, "房间-房主态");

    // 添加影片弹窗
    await page.getByRole("button", { name: "＋ 添加影片" }).click();
    await page.getByRole("dialog").waitFor();
    await maybeShot(page, "m-room-addcard");
    await diagnose(page, "房间-添加影片弹窗");
    await page.keyboard.press("Escape");

    // clock 模式检查
    await page.evaluate(() => {
      const u = new URL(location.href);
      u.searchParams.set("mode", "clock");
      location.href = u.toString();
    });
    await page.waitForURL(/mode=clock/, { timeout: 15_000 });
    await waitSyncConnected(page);
    await maybeShot(page, "m-room-clock");
    await diagnose(page, "房间-clock");

    console.log(failures === 0 ? "\n移动端布局检查通过 ✔" : `\n移动端布局检查失败：${failures} 处横向溢出 ✘`);
    process.exitCode = failures === 0 ? 0 : 1;
  } finally {
    await browser.close().catch(() => {});
    for (const c of children) c.kill("SIGTERM");
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  for (const c of children) c.kill("SIGKILL");
  process.exit(1);
});
