/**
 * P3 房间 API 测试助手：创建/加入房间的 HTTP 封装 + 服务端子进程管理。
 * 供 security.test.ts、e2e-smoke、P2 测试改造共用。
 *
 * 权限模型（注册已关闭）：服务端以 ADMIN_USERNAME/ADMIN_PASSWORD 环境变量初始化管理员；
 * 测试用 startServer 传入该环境变量，然后 loginUser 登录、createUserAsAdmin 创建普通账户。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const ADMIN_USER = "testadmin";
export const ADMIN_PASS = "adminpw123";

export interface RoomMember {
  memberToken: string;
  clientId: string;
  role: "host" | "viewer";
  kind: "user" | "guest";
  name: string;
  username: string | null;
  expiresAt: number;
}

export interface CreatedRoom extends RoomMember {
  roomId: string;
  inviteCode: string;
}

export async function postJson(base: string, url: string, body: unknown, token?: string, extraHeaders: Record<string, string> = {}): Promise<{
  status: number;
  data: Record<string, unknown>;
}> {
  const res = await fetch(`${base}${url}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

export async function getJson(base: string, url: string, token?: string, extraHeaders: Record<string, string> = {}): Promise<{
  status: number;
  data: Record<string, unknown>;
}> {
  const res = await fetch(`${base}${url}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders },
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** 登录账户 → userToken。 */
export async function loginUser(base: string, username: string, password: string): Promise<string> {
  const res = await postJson(base, "/api/auth/login", { username, password });
  if (res.status !== 200 || typeof res.data.userToken !== "string") {
    throw new Error(`登录失败 ${username}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.userToken;
}

/** 管理员创建普通账户并返回其用户名。 */
export async function createUserAsAdmin(base: string, adminToken: string, username: string, password = "userpw123"): Promise<void> {
  const res = await postJson(base, "/api/admin/users", { username, password }, adminToken);
  if (res.status !== 200) {
    throw new Error(`创建用户失败 ${username}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
}

/** 创建房间：必须携带创建者账户的用户令牌（游客 401）。 */
export function createRoom(base: string, name = "房主", userToken = ""): Promise<{
  status: number;
  data: CreatedRoom;
}> {
  return postJson(base, "/api/rooms", { name }, userToken) as unknown as Promise<{
    status: number;
    data: CreatedRoom;
  }>;
}

export function joinRoom(
  base: string,
  roomId: string,
  name: string,
  inviteCode?: string,
  userToken?: string,
): Promise<{ status: number; data: RoomMember & { error?: string } }> {
  return postJson(base, `/api/rooms/${encodeURIComponent(roomId)}/join`, {
    name,
    ...(inviteCode ? { inviteCode } : {}),
  }, userToken) as unknown as Promise<{ status: number; data: RoomMember & { error?: string } }>;
}

/** 跨平台解析 Vite CLI 入口（适配 pnpm workspace 隔离布局）。 */
export function resolveViteBin(): string {
  const candidates = [
    path.join(repoRoot, "apps/web/node_modules/vite/bin/vite.js"),
    path.join(repoRoot, "node_modules/vite/bin/vite.js"),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`未找到 vite 可执行脚本（尝试过: ${candidates.join(", ")}）`);
  return found;
}

/** 跨平台查找本机 Chrome / Chromium / Edge，支持 CHROME_PATH 覆盖。 */
export function findSystemBrowser(): string {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  const candidates = [
    // Linux
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    // macOS
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    // Windows
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("未找到系统 Chrome / Chromium / Edge（可设置 CHROME_PATH 环境变量）");
  return found;
}

/** 容器/沙箱 Linux 环境下 Chromium 需要 --no-sandbox。 */
export function browserLaunchArgs(): string[] {
  return process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
}

export interface SpawnedServer {
  proc: ChildProcess;
  stdout: string;
  dataDir: string;
  stop: () => Promise<void>;
}

/** 启动真实服务端子进程；ADMIN_USERNAME/ADMIN_PASSWORD 由调用方在 env 中给出。
 *  默认 DATA_DIR 指向每次运行新建的临时目录（测试间/运行间互不污染）。 */
export async function startServer(port: number, env: Record<string, string> = {}): Promise<SpawnedServer> {
  const dataDir = env.DATA_DIR ?? path.join(tmpdir(), `syncframe-test-${port}-${Date.now()}`);
  const proc = spawn(process.execPath, ["--import", "tsx", "apps/server/src/index.ts"], {
    cwd: repoRoot,
    env: { ...process.env, SERVER_PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async (): Promise<void> => {
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill("SIGTERM");
      });
    }
    if (!env.DATA_DIR) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  };
  const out: SpawnedServer = { proc, stdout: "", dataDir, stop };
  proc.stdout?.on("data", (d) => {
    out.stdout += String(d);
  });
  proc.stderr?.on("data", (d) => process.stderr.write(d));
  const start = Date.now();
  while (Date.now() - start < 20_000) {
    try {
      const res = await fetch(`http://localhost:${port}/api/health`);
      if (res.ok) return out;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  await stop();
  throw new Error(`服务端启动超时 (port=${port})`);
}
