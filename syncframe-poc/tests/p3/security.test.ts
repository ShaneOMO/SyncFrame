/**
 * P3 安全测试：账户权限模型 + 房间鉴权 + mediaId 受控映射 + 短期媒体凭证 + 日志泄露检查。
 *
 * 覆盖门槛：
 * - 游客（未登录）只能加入房间：创建房间 401、配置 provider 401、访问管理接口 401；
 * - 非管理账户不能管理用户（403）；OpenList 媒体操作必须使用房间创建者本人的 provider；
 * - 房间码或媒体链接不能越权访问其他媒体；
 * - 日志不泄露 OpenList 令牌、完整签名 URL 或敏感路径。
 *
 * 运行：node --import tsx --test tests/p3/security.test.ts
 * 依赖：tests/p3/openlist-stub.ts（OpenList 桩， Range/签名/raw_url 语义齐全）
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startOpenListStub } from "./openlist-stub.ts";
import {
  ADMIN_PASS,
  ADMIN_USER,
  createRoom,
  createUserAsAdmin,
  joinRoom,
  getJson,
  loginUser,
  postJson,
  startServer,
  type CreatedRoom,
  type SpawnedServer,
} from "./room-api.ts";

const PORT = 8910;
const STUB_PORT = 8911;
const BASE = `http://localhost:${PORT}`;
const WS_BASE = `ws://localhost:${PORT}`;
const HOST_USER = "host1";
const HOST_PASS = "hostpw123";

let stub: { close: () => Promise<void> };
let server: SpawnedServer;
let created: CreatedRoom;
/** host1 的账户令牌与用户令牌（provider 操作要求 X-User-Token = 房间创建者本人）。 */
let hostUserToken: string;
let hostProviderId = "";
/** 房主当前成员令牌。 */
let hostToken: string;

function wsConnect(url: string, protocols?: string | string[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("WS 连接超时"));
    }, 3000);
    ws.on("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function firstMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待 welcome 超时")), 8000);
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(data)) as Record<string, unknown>);
    });
  });
}

before(async () => {
  stub = await startOpenListStub(STUB_PORT);
  // 无 OPENLIST_* 环境变量：OpenList 凭据只存在于账户 provider 配置中。
  server = await startServer(PORT, {
    ADMIN_USERNAME: ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
  });
  // 管理员创建房主账户；房主配置自己的 OpenList provider（指向桩）。
  const adminToken = await loginUser(BASE, ADMIN_USER, ADMIN_PASS);
  await createUserAsAdmin(BASE, adminToken, HOST_USER, HOST_PASS);
  hostUserToken = await loginUser(BASE, HOST_USER, HOST_PASS);
  const setRes = await fetch(`${BASE}/api/me/providers`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${hostUserToken}` },
    body: JSON.stringify({
      providers: [
        { kind: "openlist", label: "桩", baseUrl: `http://localhost:${STUB_PORT}`, username: "stub", password: "stub" },
      ],
    }),
  });
  assert.equal(setRes.status, 200);
  const me = (await (await fetch(`${BASE}/api/me`, { headers: { Authorization: `Bearer ${hostUserToken}` } })).json()) as {
    providers: { id: string }[];
  };
  hostProviderId = me.providers[0]?.id ?? "";
  assert.ok(hostProviderId, "应能取到房主 provider id");

  const res = await createRoom(BASE, "安全测试房主", hostUserToken);
  assert.equal(res.status, 200);
  created = res.data;
  hostToken = created.memberToken;
});

after(async () => {
  await server.stop();
  await stub.close();
});

test("权限模型：游客只能加入房间（创建 401 / provider 401 / 管理接口 401）", async () => {
  // 创建房间必须登录
  const guestCreate = await createRoom(BASE, "游客房主");
  assert.equal(guestCreate.status, 401);
  // 游客不能配置 provider
  const guestProviders = await fetch(`${BASE}/api/me/providers`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ providers: [] }),
  });
  assert.equal(guestProviders.status, 401);
  // 游客不能访问管理接口
  const guestAdmin = await getJson(BASE, "/api/admin/users");
  assert.equal(guestAdmin.status, 401);
  // 注册接口已关闭（路由不存在）
  const register = await postJson(BASE, "/api/auth/register", { username: "evil", password: "pw123456" });
  assert.equal(register.status, 404);
});

test("B 站仅限登录用户，且每个登录用户必须携带自己的浏览器凭据", async () => {
  const guestQr = await getJson(BASE, "/api/bilibili/login/qrcode");
  assert.equal(guestQr.status, 401);
  assert.equal(guestQr.data.code, "BILI_USER_REQUIRED");

  const withoutBili = await postJson(BASE, `/api/rooms/${created.roomId}/media`, {
    provider: "bilibili",
    url: "BV1xx411c7mD",
  }, hostToken);
  assert.equal(withoutBili.status, 401);
  assert.equal(withoutBili.data.code, "BILI_AUTH_REQUIRED");
});

test("账户管理：非管理员 403；管理员可创建/删除/重置密码", async () => {
  const nonAdmin = await loginUser(BASE, HOST_USER, HOST_PASS);
  const forbidden = await getJson(BASE, "/api/admin/users", nonAdmin);
  assert.equal(forbidden.status, 403);

  const adminToken = await loginUser(BASE, ADMIN_USER, ADMIN_PASS);
  const list = await getJson(BASE, "/api/admin/users", adminToken);
  assert.equal(list.status, 200);
  const users = (list.data.users as { username: string; role: string }[]) ?? [];
  assert.ok(users.some((u) => u.role === "admin" && u.username === ADMIN_USER));
  assert.ok(users.some((u) => u.username === HOST_USER));

  // 创建 + 重置密码 + 删除
  const createdUser = await postJson(BASE, "/api/admin/users", { username: "tempuser", password: "pw123456" }, adminToken);
  assert.equal(createdUser.status, 200);
  const reset = await postJson(BASE, "/api/admin/users/tempuser/password", { password: "newpw5678x" }, adminToken);
  assert.equal(reset.status, 200);
  const relogin = await loginUser(BASE, "tempuser", "newpw5678x");
  assert.ok(relogin.length > 20);
  // 非管理员删除 → 403；管理员删除 → 200；删除后令牌立即失效
  const delForbidden = await fetch(`${BASE}/api/admin/users/tempuser`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${nonAdmin}` },
  });
  assert.equal(delForbidden.status, 403);
  const del = await fetch(`${BASE}/api/admin/users/tempuser`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(del.status, 200);
  const afterDel = await getJson(BASE, "/api/me", relogin);
  assert.equal(afterDel.status, 401, "被删用户令牌应立即失效");
  // 不能删除自己 / 最后一个管理员
  const delSelf = await fetch(`${BASE}/api/admin/users/${ADMIN_USER}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delSelf.status, 400);
});

test("创建房间：返回内部 GUID + 唯一邀请码 + 房主成员令牌", () => {
  assert.match(created.roomId, /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(created.inviteCode, /^[A-Z2-9]{8}$/);
  assert.equal(created.role, "host");
  assert.ok(created.memberToken.length > 20);
  assert.equal(created.kind, "user");
  assert.equal(created.name, HOST_USER);
  assert.ok(!("hostSecret" in created), "房主身份不得依赖浏览器持有的独立密钥");
});

test("邀请码在当前实例唯一", async () => {
  const duplicate = await postJson(BASE, "/api/rooms", { name: "重复邀请码", inviteCode: created.inviteCode }, hostUserToken);
  assert.equal(duplicate.status, 409);
});

test("房间名在当前实例唯一且不区分大小写", async () => {
  const original = await postJson(BASE, "/api/rooms", { name: "EmoRoom" }, hostUserToken);
  assert.equal(original.status, 200);
  const duplicate = await postJson(BASE, "/api/rooms", { name: "emoroom" }, hostUserToken);
  assert.equal(duplicate.status, 409);
  assert.match(String(duplicate.data.error), /房间名.*已被占用/);
});

test("重命名房间时也不能占用其他房间名", async () => {
  const other = await postJson(BASE, "/api/rooms", { name: "已占用房间名" }, hostUserToken);
  assert.equal(other.status, 200);
  const renamed = await postJson(BASE, `/api/rooms/${created.roomId}/rename`, { name: "已占用房间名" }, hostToken);
  assert.equal(renamed.status, 409);
  assert.equal(renamed.data.code, "ROOM_NAME_TAKEN");
});

test("加入房间：邀请码错误与房间不存在返回明确错误", async () => {
  const bad = await joinRoom(BASE, created.roomId, "小明", "XXXXXX");
  assert.equal(bad.status, 403);
  const noRoom = await joinRoom(BASE, "zzzzzz", "小明", created.inviteCode);
  assert.equal(noRoom.status, 404);
});

test("加入房间：正确邀请码 → 观众成员令牌（clientId 由服务端签发，重复加入各自独立）", async () => {
  const v1 = await joinRoom(BASE, created.roomId, "小红", created.inviteCode);
  assert.equal(v1.status, 200);
  assert.equal(v1.data.role, "viewer");
  assert.equal(v1.data.kind, "guest");
  assert.equal(v1.data.name, "小红");
  assert.equal(v1.data.username, null);
  assert.ok(v1.data.clientId.length >= 8);
  const v2 = await joinRoom(BASE, created.roomId, "小红", created.inviteCode);
  assert.equal(v2.status, 200);
  assert.notEqual(v2.data.memberToken, v1.data.memberToken);
  // 两个令牌都有效（观众刷新走 sessionStorage 原令牌，不做身份重认领）
  const auth1 = await getJson(BASE, `/api/rooms/${created.roomId}/media`, v1.data.memberToken);
  assert.equal(auth1.status, 200);
});

test("房主只凭创建者账户重进，昵称不能伪造且无需邀请码", async () => {
  const rejoin = await joinRoom(BASE, created.roomId, "伪造昵称", undefined, hostUserToken);
  assert.equal(rejoin.status, 200);
  assert.equal(rejoin.data.role, "host");
  assert.equal(rejoin.data.kind, "user");
  assert.equal(rejoin.data.name, HOST_USER);
  assert.equal(rejoin.data.username, HOST_USER);
  assert.equal(rejoin.data.clientId, created.clientId);
  hostToken = rejoin.data.memberToken;
  const session = await getJson(BASE, `/api/rooms/${created.roomId}/session`, hostToken);
  assert.equal(session.status, 200);
  assert.equal(session.data.role, "host");
  assert.equal(session.data.name, HOST_USER);
});

test("登录成员与游客分轨显示；失效账户令牌不能降级成游客", async () => {
  const accountToken = await loginUser(BASE, ADMIN_USER, ADMIN_PASS);
  const member = await joinRoom(BASE, created.roomId, "游客假名", created.inviteCode, accountToken);
  assert.equal(member.status, 200);
  assert.equal(member.data.role, "viewer");
  assert.equal(member.data.kind, "user");
  assert.equal(member.data.name, ADMIN_USER);
  assert.equal(member.data.username, ADMIN_USER);
  const withoutInvite = await joinRoom(BASE, created.roomId, ADMIN_USER, undefined, accountToken);
  assert.equal(withoutInvite.status, 403, "非房主登录用户也必须提供邀请码");
  const expired = await joinRoom(BASE, created.roomId, "不应成为游客", created.inviteCode, "invalid-user-token");
  assert.equal(expired.status, 401);
});

test("手动加入只需要邀请码，不需要知道内部房间 GUID", async () => {
  const joined = await postJson(BASE, "/api/rooms/join", { inviteCode: created.inviteCode, name: "邀请码观众" });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.roomId, created.roomId);
  assert.equal(joined.data.kind, "guest");
});

test("无邀请码的公开房间允许任何用户直接进入", async () => {
  const publicRoom = await postJson(BASE, "/api/rooms", { name: "公开房间", noInvite: true }, hostUserToken);
  assert.equal(publicRoom.status, 200);
  const joined = await joinRoom(BASE, String(publicRoom.data.roomId), "公开游客");
  assert.equal(joined.status, 200);
  assert.equal(joined.data.kind, "guest");
});

test("WS 入场：无令牌 / 伪造令牌 → 拒绝；有效观众令牌 → welcome", async () => {
  await assert.rejects(wsConnect(`${WS_BASE}/ws?room=${created.roomId}`));
  await assert.rejects(wsConnect(`${WS_BASE}/ws?room=${created.roomId}&token=forged-token`));
  // 不存在的房间同样拒绝
  await assert.rejects(wsConnect(`${WS_BASE}/ws?room=noroom&token=forged-token`));

  const v = await joinRoom(BASE, created.roomId, "WS观众", created.inviteCode);
  const ws = await wsConnect(`${WS_BASE}/ws?room=${created.roomId}&token=${v.data.memberToken}`);
  const welcome = await firstMessage(ws);
  assert.equal(welcome.t, "welcome");
  assert.equal(welcome.role, "viewer");
  assert.equal(welcome.you, v.data.clientId);
  const roster = (welcome.members as { id: string; kind: string }[]).find((m) => m.id === v.data.clientId);
  assert.equal(roster?.kind, "guest");
  ws.close();

  // 子协议鉴权（浏览器主路径：不进 URL）
  const wsProto = await wsConnect(`${WS_BASE}/ws?room=${created.roomId}`, ["syncframe.v1", `sf.token.${v.data.memberToken}`]);
  assert.equal(wsProto.protocol, "syncframe.v1");
  const welcomeProto = await firstMessage(wsProto);
  assert.equal(welcomeProto.t, "welcome");
  assert.equal(welcomeProto.you, v.data.clientId);
  wsProto.close();
});

test("浏览/搜索：观众 403（不能浏览未授权目录），无令牌 401，房主 200（需本人 provider）", async () => {
  const v = await joinRoom(BASE, created.roomId, "浏览观众", created.inviteCode);
  const viewerBrowse = await getJson(BASE, `/api/browse?room=${created.roomId}&provider=${hostProviderId}&path=/`, v.data.memberToken, { "X-User-Token": hostUserToken });
  assert.equal(viewerBrowse.status, 403);
  const anonBrowse = await getJson(BASE, `/api/browse?room=${created.roomId}&provider=${hostProviderId}&path=/`);
  assert.equal(anonBrowse.status, 401);
  // 房主浏览必须用创建者本人的用户令牌：缺失 → 401，他人令牌 → 403
  const noUserToken = await getJson(BASE, `/api/browse?room=${created.roomId}&provider=${hostProviderId}&path=/movies`, hostToken);
  assert.equal(noUserToken.status, 401);
  const adminToken2 = await loginUser(BASE, ADMIN_USER, ADMIN_PASS);
  const wrongUser = await getJson(
    BASE,
    `/api/browse?room=${created.roomId}&provider=${hostProviderId}&path=/movies`,
    hostToken,
    { "X-User-Token": adminToken2 },
  );
  assert.equal(wrongUser.status, 403);
  const hostBrowse = await getJson(
    BASE,
    `/api/browse?room=${created.roomId}&provider=${hostProviderId}&path=/movies`,
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(hostBrowse.status, 200);
  const content = hostBrowse.data.content as { name: string; isDir: boolean }[];
  assert.ok(content.some((c) => c.name === "a.mkv" && !c.isDir));

  const viewerSearch = await getJson(
    BASE,
    `/api/search?room=${created.roomId}&provider=${hostProviderId}&keywords=mkv`,
    v.data.memberToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(viewerSearch.status, 403);
  const hostSearch = await getJson(
    BASE,
    `/api/search?room=${created.roomId}&provider=${hostProviderId}&keywords=mkv`,
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(hostSearch.status, 200);
  assert.ok(((hostSearch.data.content as unknown[]) ?? []).length >= 1);
});

test("注册媒体：观众 403；房主用本人 provider 注册成功返回不透明 mediaId + 自动注册外挂字幕", async () => {
  const v = await joinRoom(BASE, created.roomId, "注册观众", created.inviteCode);
  const viewerReg = await postJson(
    BASE,
    `/api/rooms/${created.roomId}/media`,
    { provider: hostProviderId, path: "/movies/a.mkv" },
    v.data.memberToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(viewerReg.status, 403);

  const hostReg = await postJson(
    BASE,
    `/api/rooms/${created.roomId}/media`,
    { provider: hostProviderId, path: "/movies/a.mkv" },
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(hostReg.status, 200);
  assert.match(String(hostReg.data.mediaId), /^m_[a-z0-9]{8}$/);
  const related = (hostReg.data.related as { name: string; mediaId: string }[]) ?? [];
  assert.ok(related.some((r) => r.name === "a.srt"), "外挂字幕应自动注册");

  // 环境变量 OpenList 已移除：不带 provider 直接 400，不触及任何 OpenList
  const noProvider = await postJson(
    BASE,
    `/api/rooms/${created.roomId}/media`,
    { path: "/movies/a.mkv" },
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(noProvider.status, 400);

  // 路径穿越：直接 400，不触及 OpenList
  const traversal = await postJson(
    BASE,
    `/api/rooms/${created.roomId}/media`,
    { provider: hostProviderId, path: "/../secret.mkv" },
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(traversal.status, 400);

  // 幂等：同路径重复注册返回同一 mediaId 且标记 duplicate: true
  const again = await postJson(
    BASE,
    `/api/rooms/${created.roomId}/media`,
    { provider: hostProviderId, path: "/movies/a.mkv" },
    hostToken,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(again.data.mediaId, hostReg.data.mediaId);
  assert.equal(again.data.duplicate, true);
});

async function registeredMediaId(): Promise<string> {
  const list = await getJson(BASE, `/api/rooms/${created.roomId}/media`, hostToken);
  const media = (list.data.media as { mediaId: string; kind: string }[]) ?? [];
  const video = media.find((m) => m.kind === "video");
  assert.ok(video, "房间应有已注册视频");
  return video.mediaId;
}

test("grant：无令牌 401；未注册 mediaId 404；跨房间 mediaId 404；观众可授权且字节可取", async () => {
  const mediaId = await registeredMediaId();
  const v = await joinRoom(BASE, created.roomId, "授权观众", created.inviteCode);

  const noToken = await getJson(BASE, `/api/rooms/${created.roomId}/media/${mediaId}/grant`);
  assert.equal(noToken.status, 401);
  const unknown = await getJson(BASE, `/api/rooms/${created.roomId}/media/m_zzzzzzzz/grant`, v.data.memberToken);
  assert.equal(unknown.status, 404);

  // 跨房间：另一个房间的媒体在本房间不可见（不暴露存在性）
  const other = await createRoom(BASE, "另一房主", hostUserToken);
  const otherReg = await postJson(
    BASE,
    `/api/rooms/${other.data.roomId}/media`,
    { provider: hostProviderId, path: "/movies/b.mp4" },
    other.data.memberToken,
    { "X-User-Token": hostUserToken },
  );
  const cross = await getJson(
    BASE,
    `/api/rooms/${created.roomId}/media/${String(otherReg.data.mediaId)}/grant`,
    v.data.memberToken,
  );
  assert.equal(cross.status, 404);

  // 观众授权成功，URL 可直接 Range 读取（非 OpenList 登录用户可观看指定视频）
  const grant = await getJson(BASE, `/api/rooms/${created.roomId}/media/${mediaId}/grant`, v.data.memberToken);
  assert.equal(grant.status, 200);
  assert.equal(typeof grant.data.url, "string");
  assert.ok(Number(grant.data.expiresInSec) > 0, "应返回短期凭证有效期提示");
  const mediaRes = await fetch(`${BASE}${grant.data.url}`, { headers: { Range: "bytes=0-1023" } });
  assert.equal(mediaRes.status, 206);
  const buf = await mediaRes.arrayBuffer();
  assert.equal(buf.byteLength, 1024);
});

test("grant 缓存：同一成员 60s 内重复授权返回 cached=true", async () => {
  const mediaId = await registeredMediaId();
  const g1 = await getJson(BASE, `/api/rooms/${created.roomId}/media/${mediaId}/grant`, hostToken);
  const g2 = await getJson(BASE, `/api/rooms/${created.roomId}/media/${mediaId}/grant`, hostToken);
  assert.equal(g1.data.cached, false);
  assert.equal(g2.data.cached, true);
  assert.equal(g1.data.url, g2.data.url);
});

test("外挂字幕授权与视频一致：同 grant 路径、同存储前缀", async () => {
  const list = await getJson(BASE, `/api/rooms/${created.roomId}/media`, hostToken);
  const media = (list.data.media as { mediaId: string; kind: string; name: string }[]) ?? [];
  const video = media.find((m) => m.kind === "video");
  const subtitle = media.find((m) => m.kind === "subtitle");
  assert.ok(video && subtitle, "应有视频 + 字幕");
  const v = await joinRoom(BASE, created.roomId, "字幕观众", created.inviteCode);
  const vg = await getJson(BASE, `/api/rooms/${created.roomId}/media/${video!.mediaId}/grant`, v.data.memberToken);
  const sg = await getJson(BASE, `/api/rooms/${created.roomId}/media/${subtitle!.mediaId}/grant`, v.data.memberToken);
  assert.equal(vg.status, 200);
  assert.equal(sg.status, 200);
  // 跨域修复后两者都是本站 /stream 反代地址（票据绑定存储上游），不再直接暴露存储直链。
  const videoUrl = new URL(String(vg.data.url), BASE);
  const subUrl = new URL(String(sg.data.url), BASE);
  assert.equal(videoUrl.origin, subUrl.origin, "字幕与视频应来自同一授权出口");
  assert.match(videoUrl.pathname, /^\/api\/rooms\/[^/]+\/media\/[^/]+\/stream$/, "视频应走 /stream 反代");
  assert.match(subUrl.pathname, /^\/api\/rooms\/[^/]+\/media\/[^/]+\/stream$/, "字幕应走 /stream 反代");
  assert.ok(videoUrl.searchParams.get("ticket"), "视频票据存在");
  assert.ok(subUrl.searchParams.get("ticket"), "字幕票据存在");
  const subRes = await fetch(`${BASE}${sg.data.url}`, { headers: { Range: "bytes=0-99" } });
  assert.equal(subRes.status, 206);
});

test("WS 广播只含不透明 mediaId：无 URL、无签名、无路径", async () => {
  const mediaId = await registeredMediaId();
  const v = await joinRoom(BASE, created.roomId, "抓包观众", created.inviteCode);
  const ws = await wsConnect(`${WS_BASE}/ws?room=${created.roomId}&token=${v.data.memberToken}`);
  await firstMessage(ws); // welcome
  const captured: string[] = [];
  ws.on("message", (d) => captured.push(String(d)));

  // 房主在 WS 上发 load（走 SyncClient 相同消息形态）
  const hostWs = await wsConnect(`${WS_BASE}/ws?room=${created.roomId}&token=${hostToken}`);
  await firstMessage(hostWs);
  hostWs.send(
    JSON.stringify({
      t: "cmd",
      action: "load",
      mediaId,
      mediaMeta: { name: "a.mkv" },
      positionMs: 0,
      paused: true,
      rate: 1,
    }),
  );
  await new Promise((r) => setTimeout(r, 500));
  hostWs.close();
  ws.close();

  const stateMsg = captured.find((m) => m.includes('"t":"state"'));
  assert.ok(stateMsg, "观众应收到 state 广播");
  assert.ok(!stateMsg.includes("http"), "广播不得包含 URL");
  assert.ok(!stateMsg.includes("sign="), "广播不得包含签名");
  assert.ok(!stateMsg.includes("/movies"), "广播不得包含文件路径");
  assert.ok(stateMsg.includes(`"mediaId":"${mediaId}"`));
});

test("WS 权限门：观众令牌连接后发送控制命令被服务端拒绝", async () => {
  const v = await joinRoom(BASE, created.roomId, "越权观众", created.inviteCode);
  const ws = await wsConnect(`${WS_BASE}/ws?room=${created.roomId}&token=${v.data.memberToken}`);
  await firstMessage(ws);
  const rejected = new Promise<string>((resolve) => {
    ws.on("message", (d) => {
      const m = JSON.parse(String(d)) as { t?: string; reason?: string };
      if (m.t === "rejected" && m.reason) resolve(m.reason);
    });
  });
  ws.send(JSON.stringify({ t: "cmd", action: "play", positionMs: 0 }));
  const reason = await Promise.race([rejected, new Promise<string>((r) => setTimeout(() => r(""), 2000))]);
  assert.ok(reason.includes("房主"), `观众命令应被拒绝，实际: ${reason || "无响应"}`);
  ws.close();
});

test("邀请码轮换：旧码立即失效，新码可加入；观众无权重置", async () => {
  const old = await joinRoom(BASE, created.roomId, "轮换前观众", created.inviteCode);
  assert.equal(old.status, 200, "轮换前的邀请码应有效");
  const viewerRotate = await postJson(BASE, `/api/rooms/${created.roomId}/invite/rotate`, {}, old.data.memberToken);
  assert.equal(viewerRotate.status, 403, "观众重置邀请码必须 403");

  const res = await postJson(BASE, `/api/rooms/${created.roomId}/invite/rotate`, {}, hostToken);
  assert.equal(res.status, 200);
  const newCode = String(res.data.inviteCode ?? "");
  assert.match(newCode, /^[A-Z2-9]{8}$/);
  assert.notEqual(newCode, created.inviteCode);
  const withOld = await joinRoom(BASE, created.roomId, "旧码观众", created.inviteCode);
  assert.equal(withOld.status, 403, "旧邀请码必须失效");
  const withNew = await joinRoom(BASE, created.roomId, "新码观众", newCode);
  assert.equal(withNew.status, 200, "新邀请码应可加入");
  // 后续用例若以邀请码加入，使用新码
  created.inviteCode = newCode;
});

test("删除媒体：删直链不误删 OpenList 字幕；删 OpenList 视频后旧 /stream 票据立即失效", async () => {
  const r = await createRoom(BASE, "删除媒体测试房", hostUserToken);
  assert.equal(r.status, 200);
  const rid = r.data.roomId;
  const tok = r.data.memberToken;

  const olReg = await postJson(
    BASE,
    `/api/rooms/${rid}/media`,
    { provider: hostProviderId, path: "/movies/a.mkv" },
    tok,
    { "X-User-Token": hostUserToken },
  );
  assert.equal(olReg.status, 200);
  const olVideoId = String(olReg.data.mediaId);
  const olSubId = String(((olReg.data.related as { mediaId: string }[]) ?? [])[0]?.mediaId ?? "");
  assert.ok(olSubId, "应自动注册字幕");

  const directReg = await postJson(
    BASE,
    `/api/rooms/${rid}/media`,
    { provider: "direct", name: "测试直链", url: "https://example.com/clip.mp4" },
    tok,
  );
  assert.equal(directReg.status, 200);
  const directId = String(directReg.data.mediaId);

  const vg = await getJson(BASE, `/api/rooms/${rid}/media/${olVideoId}/grant`, tok);
  const sg = await getJson(BASE, `/api/rooms/${rid}/media/${olSubId}/grant`, tok);
  assert.equal(vg.status, 200);
  assert.equal(sg.status, 200);
  const videoStreamUrl = String(vg.data.url);
  const subStreamUrl = String(sg.data.url);

  // 删除直链视频：不能误删 OpenList 外挂字幕
  const delDirect = await fetch(`${BASE}/api/rooms/${rid}/media/${directId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(delDirect.status, 200);
  const listAfterDirect = await getJson(BASE, `/api/rooms/${rid}/media`, tok);
  const idsAfterDirect = ((listAfterDirect.data.media as { mediaId: string }[]) ?? []).map((m) => m.mediaId);
  assert.ok(idsAfterDirect.includes(olSubId), "删直链后 OpenList 字幕必须保留");
  assert.equal((await fetch(`${BASE}${subStreamUrl}`, { headers: { Range: "bytes=0-15" } })).status, 206);

  // 删除 OpenList 视频：联动删除同目录字幕，且旧 /stream 票据立刻失效（401）
  const delOl = await fetch(`${BASE}/api/rooms/${rid}/media/${olVideoId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(delOl.status, 200);
  const listAfterOl = await getJson(BASE, `/api/rooms/${rid}/media`, tok);
  assert.equal(((listAfterOl.data.media as unknown[]) ?? []).length, 0);
  assert.equal((await fetch(`${BASE}${videoStreamUrl}`, { headers: { Range: "bytes=0-15" } })).status, 401);
  assert.equal((await fetch(`${BASE}${subStreamUrl}`, { headers: { Range: "bytes=0-15" } })).status, 401);
});

test("删除房间：在线 WS 收到 4003 且原有 /stream 票据与会话失效", async () => {
  const r = await createRoom(BASE, "删除房间测试", hostUserToken);
  assert.equal(r.status, 200);
  const rid = r.data.roomId;
  const tok = r.data.memberToken;

  const reg = await postJson(
    BASE,
    `/api/rooms/${rid}/media`,
    { provider: hostProviderId, path: "/movies/b.mp4" },
    tok,
    { "X-User-Token": hostUserToken },
  );
  const grant = await getJson(BASE, `/api/rooms/${rid}/media/${String(reg.data.mediaId)}/grant`, tok);
  assert.equal(grant.status, 200);
  const streamUrl = String(grant.data.url);

  const ws = await wsConnect(`${WS_BASE}/ws?room=${rid}`, ["syncframe.v1", `sf.token.${tok}`]);
  await firstMessage(ws);
  const closed = new Promise<number>((resolve) => {
    ws.once("close", (code) => resolve(code));
  });

  const del = await fetch(`${BASE}/api/rooms/${rid}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${hostUserToken}` },
  });
  assert.equal(del.status, 200);
  assert.equal(await closed, 4003, "房间被删除时在线成员 WS 应收到 4003");
  assert.equal((await fetch(`${BASE}${streamUrl}`, { headers: { Range: "bytes=0-15" } })).status, 401);
  assert.equal((await getJson(BASE, `/api/rooms/${rid}/session`, tok)).status, 401);
});

test("删除房间后使用相同房间名和邀请码可重建同一 roomId（且清空影片列表）", async () => {
  const r1 = await postJson(BASE, "/api/rooms", { name: "可重建房间", inviteCode: "SAME2026" }, hostUserToken);
  assert.equal(r1.status, 200);
  const rid1 = String(r1.data.roomId);
  const tok1 = String(r1.data.memberToken);

  const addRes = await postJson(
    BASE,
    `/api/rooms/${rid1}/media`,
    { provider: "direct", name: "重建前电影", url: "https://example.com/before.mp4" },
    tok1,
  );
  assert.equal(addRes.status, 200);

  const delRes = await fetch(`${BASE}/api/rooms/${rid1}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${hostUserToken}` },
  });
  assert.equal(delRes.status, 200);

  const r2 = await postJson(BASE, "/api/rooms", { name: "可重建房间", inviteCode: "same2026" }, hostUserToken);
  assert.equal(r2.status, 200);
  assert.equal(String(r2.data.roomId), rid1, "相同房间名和邀请码应重建同一 roomId");
  assert.equal(r2.data.inviteCode, "SAME2026");

  const mediaAfter = await getJson(BASE, `/api/rooms/${rid1}/media`, String(r2.data.memberToken));
  assert.equal(mediaAfter.status, 200);
  assert.equal(((mediaAfter.data.media as unknown[]) ?? []).length, 0, "重建后的房间影片列表应为空");
});

test("房间有效期（TTL）：无影片超时自动踢出并清理，有影片且在线时保活直至离线超时", async () => {
  const TTL_PORT = 8960;
  const TTL_BASE = `http://localhost:${TTL_PORT}`;
  const TTL_WS_BASE = `ws://localhost:${TTL_PORT}`;
  const ttlServer = await startServer(TTL_PORT, {
    ADMIN_USERNAME: ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    ROOM_TTL_MS: "400",
    ROOM_SWEEP_INTERVAL_MS: "60",
  });
  try {
    const adminToken = await loginUser(TTL_BASE, ADMIN_USER, ADMIN_PASS);

    // 1) 列表与媒体接口返回 TTL 提示；无影片超时后在线 WS 收到 4003 且可同名同码重建
    const rEmpty = await postJson(TTL_BASE, "/api/rooms", { name: "短命空房", inviteCode: "TTL1" }, adminToken);
    assert.equal(rEmpty.status, 200);
    const emptyId = String(rEmpty.data.roomId);
    const emptyTok = String(rEmpty.data.memberToken);

    const listRes = await getJson(TTL_BASE, "/api/rooms", adminToken);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.roomTtlMs, 400);
    const listed = (listRes.data.rooms as { roomId: string; expiryReason: string }[]).find((x) => x.roomId === emptyId);
    assert.equal(listed?.expiryReason, "no-media");

    const ws1 = await wsConnect(`${TTL_WS_BASE}/ws?room=${emptyId}`, ["syncframe.v1", `sf.token.${emptyTok}`]);
    await firstMessage(ws1);
    const ws1Closed = new Promise<number>((resolve) => {
      ws1.once("close", (code) => resolve(code));
    });
    assert.equal(await ws1Closed, 4003, "无影片超时应主动关闭在线 WS（4003）");
    assert.equal((await getJson(TTL_BASE, `/api/rooms/${emptyId}/session`, emptyTok)).status, 401);

    const recreated = await postJson(TTL_BASE, "/api/rooms", { name: "短命空房", inviteCode: "TTL1" }, adminToken);
    assert.equal(recreated.status, 200);
    assert.equal(String(recreated.data.roomId), emptyId, "过期清理后应可用相同房间名和邀请码重建同一 roomId");

    // 2) 有影片 + WS 在线时超过 TTL 仍存活；删片或离线后再超 TTL 自动清理
    const rLive = await postJson(TTL_BASE, "/api/rooms", { name: "常驻有片房", inviteCode: "LIVE1" }, adminToken);
    assert.equal(rLive.status, 200);
    const liveId = String(rLive.data.roomId);
    const liveTok = String(rLive.data.memberToken);

    const addVid = await postJson(
      TTL_BASE,
      `/api/rooms/${liveId}/media`,
      { provider: "direct", name: "常驻片.mp4", url: "https://example.com/live.mp4" },
      liveTok,
    );
    assert.equal(addVid.status, 200);

    const mediaWithVideo = await getJson(TTL_BASE, `/api/rooms/${liveId}/media`, liveTok);
    assert.equal(mediaWithVideo.status, 200);
    assert.equal((mediaWithVideo.data.roomExpiry as { expiryReason?: string } | undefined)?.expiryReason, "inactive");

    const ws2 = await wsConnect(`${TTL_WS_BASE}/ws?room=${liveId}`, ["syncframe.v1", `sf.token.${liveTok}`]);
    await firstMessage(ws2);

    // 等待超过 ROOM_TTL_MS=400ms，有片且有连接不应被清理
    await new Promise((r) => setTimeout(r, 600));
    assert.equal((await getJson(TTL_BASE, `/api/rooms/${liveId}/session`, liveTok)).status, 200, "有影片且在线时不应过期");

    // 删掉影片后应切回 no-media，且清理两个房间释放端口前先断开 ws2
    const delVid = await fetch(`${TTL_BASE}/api/rooms/${liveId}/media/${String(addVid.data.mediaId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${liveTok}` },
    });
    assert.equal(delVid.status, 200);
    const mediaEmptyAgain = await getJson(TTL_BASE, `/api/rooms/${liveId}/media`, liveTok);
    assert.equal((mediaEmptyAgain.data.roomExpiry as { expiryReason?: string } | undefined)?.expiryReason, "no-media");

    // 重新加回视频并断开连接：离线超过 TTL 后因 inactive 过期
    const addVid2 = await postJson(
      TTL_BASE,
      `/api/rooms/${liveId}/media`,
      { provider: "direct", name: "常驻片2.mp4", url: "https://example.com/live2.mp4" },
      liveTok,
    );
    assert.equal(addVid2.status, 200);
    ws2.close();
    await new Promise((r) => setTimeout(r, 650));
    assert.equal((await getJson(TTL_BASE, `/api/rooms/${liveId}/session`, liveTok)).status, 401, "离线超过 TTL 后应已清理");
  } finally {
    await ttlServer.stop();
  }
});

test("异常请求：非法 JSON 返回 400（非 500）", async () => {
  const res = await fetch(`${BASE}/api/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${hostUserToken}` },
    body: "{not-json",
  });
  assert.equal(res.status, 400);
});

test("限流：join 端点 60s 超过 20 次 → 429", async () => {
  let lastStatus = 0;
  for (let i = 0; i < 21; i++) {
    const res = await joinRoom(BASE, created.roomId, "刷", created.inviteCode);
    lastStatus = res.status;
  }
  assert.equal(lastStatus, 429, `第 21 次加入应被限流，实际 ${lastStatus}`);
});

test("审计日志不泄露令牌 / 签名 URL / 文件路径", () => {
  const auditLines = server.stdout.split("\n").filter((l) => l.includes("[audit]"));
  assert.ok(auditLines.length > 0, "应有审计日志");
  for (const line of auditLines) {
    assert.ok(!line.includes(hostToken), `日志含房主令牌: ${line}`);
    assert.ok(!line.includes("sign="), `日志含签名: ${line}`);
    assert.ok(!line.includes("/movies"), `日志含文件路径: ${line}`);
    assert.ok(!line.includes("stub-openlist-token"), `日志含 OpenList 令牌: ${line}`);
  }
  // WS 拒绝日志只留令牌指纹
  const rejectedLine = auditLines.find((l) => l.includes("auth:ws-rejected"));
  assert.ok(!rejectedLine?.includes("forged-token"), "拒绝日志不得回显原始令牌");
});
