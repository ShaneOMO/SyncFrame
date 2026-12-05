/**
 * P4 模块化视频 provider 单元测试：
 * - DirectMediaProvider（URL 校验 / 名称推断 / 幂等去重 / grant）
 * - BilibiliMediaProvider（分 P / b23.tv 短链 / 自定义来源标签 / 凭据续期 / grant 鉴权）
 * - OpenListMediaProvider（路径校验 / 多 provider 去重隔离 / 外挂字幕不串源 / browse+search 401 重登 / invalidateUser / grant 票据）
 * - MediaProviderRegistry（provider="auto" 自动识别分发 / 错误处理）
 * - media-input 前端输入辅助纯函数
 */

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { OpenListAdapterError, OpenListClient } from "../../packages/openlist-adapter/src/index.ts";
import {
  BilibiliClient,
  isB23ShortUrl,
  parseVideoPage,
  resolveB23ShortUrl,
  type BiliCredential,
} from "../../apps/server/src/bilibili.ts";
import { RoomRegistry, type MemberRecord } from "../../apps/server/src/room-auth.ts";
import { UserAccounts } from "../../apps/server/src/user-accounts.ts";
import {
  BilibiliMediaProvider,
  DirectMediaProvider,
  MediaProviderRegistry,
  OpenListMediaProvider,
  ProviderError,
  detectProviderFromUrl,
  inferDirectName,
  validateDirectUrl,
} from "../../apps/server/src/providers/index.ts";
import {
  detectInputKind,
  inferDirectTitleFromUrl,
  normalizeOpenListPath,
} from "../../apps/web/src/pages/room/media-input.ts";

const ORIGINAL_FETCH = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function makeRoomSetup() {
  const accounts = new UserAccounts();
  accounts.initAdmin("admin", "admin-pass-123");
  accounts.createUser("admin", "alice", "alice-pass-123");
  accounts.createUser("admin", "bob", "bob-pass-123");
  const registry = new RoomRegistry();
  const { room, member: host } = registry.createRoom("alice", { roomName: "测试房" });
  const joinedViewer = registry.joinRoom(room.roomId, {
    guestName: "观众游客",
    inviteCode: room.inviteCode!,
  });
  assert.equal(joinedViewer.ok, true);
  const viewerGuest: MemberRecord = (joinedViewer as { ok: true; member: MemberRecord }).member;
  const joinedUser = registry.joinRoom(room.roomId, {
    username: "bob",
    inviteCode: room.inviteCode!,
  });
  assert.equal(joinedUser.ok, true);
  const viewerUser: MemberRecord = (joinedUser as { ok: true; member: MemberRecord }).member;
  return { accounts, registry, roomId: room.roomId, host, viewerGuest, viewerUser };
}

function credFixture(overrides: Partial<BiliCredential> = {}): BiliCredential {
  return {
    version: 1,
    sessdata: "sess-1",
    biliJct: "jct-1",
    buvid3: "buvid-1",
    dedeUserId: "1001",
    acTimeValue: "ac-1",
    uname: "小电视",
    lastRefreshCheckAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

// ── DirectMediaProvider ────────────────────────────────────────────

test("DirectMediaProvider：URL 校验拒绝空串、非 http/https 与带凭证地址", () => {
  assert.throws(() => validateDirectUrl(""), (err: unknown) => err instanceof ProviderError && err.status === 400);
  assert.throws(() => validateDirectUrl("ftp://example.com/a.mp4"), (err: unknown) => err instanceof ProviderError && err.status === 400);
  assert.throws(() => validateDirectUrl("not a url"), (err: unknown) => err instanceof ProviderError && err.status === 400);
  assert.throws(
    () => validateDirectUrl("https://user:pass@example.com/a.mp4"),
    (err: unknown) => err instanceof ProviderError && err.status === 400,
  );
  assert.equal(validateDirectUrl("  https://example.com/video.mp4  "), "https://example.com/video.mp4");
});

test("DirectMediaProvider：inferDirectName 支持中文解码、query 剥离与根路径兜底", () => {
  assert.equal(inferDirectName("https://cdn.example.com/path/%E4%B8%AD%E6%96%87%20%E7%94%B5%E5%BD%B1.mp4?token=123"), "中文 电影.mp4");
  assert.equal(inferDirectName("https://cdn.example.com/"), "直链视频");
  assert.equal(inferDirectName("https://cdn.example.com"), "直链视频");
});

test("DirectMediaProvider：名称缺省自动推断，重复添加返回 duplicate=true 且保留原名称", async () => {
  const { registry, roomId, host } = makeRoomSetup();
  const provider = new DirectMediaProvider();
  const reg = new MediaProviderRegistry([provider]);

  const first = await reg.registerMedia(
    registry,
    { provider: "direct", url: "https://cdn.example.com/films/demo%201080p.mp4?auth=xyz" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.equal(first.name, "demo 1080p.mp4");
  assert.equal(first.provider, "直链");
  assert.equal(first.duplicate, false);

  const dup = await reg.registerMedia(
    registry,
    { provider: "direct", name: "新名字", url: "https://cdn.example.com/films/demo%201080p.mp4?auth=xyz" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.equal(dup.mediaId, first.mediaId);
  assert.equal(dup.name, "demo 1080p.mp4");
  assert.equal(dup.duplicate, true);

  const grant = await reg.grantMedia(registry, {
    roomId,
    mediaId: first.mediaId,
    member: host,
    biliCredential: null,
    userAgent: "UA",
    issueStreamUrl: () => {
      throw new Error("直链不应生成流代理票据");
    },
  });
  assert.ok(grant);
  assert.equal(grant.url, "https://cdn.example.com/films/demo%201080p.mp4?auth=xyz");
  assert.equal(grant.name, "demo 1080p.mp4");
});

// ── BilibiliMediaProvider ──────────────────────────────────────────

test("bilibili 辅助函数：parseVideoPage 与 isB23ShortUrl / resolveB23ShortUrl", async () => {
  assert.equal(parseVideoPage("https://www.bilibili.com/video/BV1xx411c7mD"), undefined);
  assert.equal(parseVideoPage("https://www.bilibili.com/video/BV1xx411c7mD?p=1"), undefined);
  assert.equal(parseVideoPage("https://www.bilibili.com/video/BV1xx411c7mD?p=abc"), undefined);
  assert.equal(parseVideoPage("https://www.bilibili.com/video/BV1xx411c7mD?p=2"), 2);
  assert.equal(parseVideoPage("BV1xx411c7mD?p=3"), 3);

  assert.equal(isB23ShortUrl("https://b23.tv/abc123"), true);
  assert.equal(isB23ShortUrl("https://user:pass@b23.tv/abc123"), false);
  assert.equal(isB23ShortUrl("https://b23.tv/"), false);
  assert.equal(isB23ShortUrl("https://example.com/abc"), false);

  globalThis.fetch = (async () =>
    new Response(null, {
      status: 302,
      headers: { Location: "https://www.bilibili.com/video/BV1ab411c7mD?p=2" },
    })) as typeof fetch;
  assert.equal(await resolveB23ShortUrl("https://b23.tv/abc123"), "https://www.bilibili.com/video/BV1ab411c7mD?p=2");

  // 拒绝跳转到非 bilibili 域名的短链目标
  globalThis.fetch = (async () =>
    new Response(null, {
      status: 302,
      headers: { Location: "https://evil.example.com/BV1ab411c7mD" },
    })) as typeof fetch;
  assert.equal(await resolveB23ShortUrl("https://b23.tv/evil"), null);
});

test("BilibiliClient.getVideoInfo：传入 page=2 时从 pages 选中对应分 P cid 与标题", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        code: 0,
        message: "0",
        data: {
          aid: 999,
          bvid: "BV1ab411c7mD",
          title: "合集总标题",
          cid: 1001,
          pages: [
            { cid: 1001, page: 1, part: "第一幕" },
            { cid: 1002, page: 2, part: "第二幕" },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const client = new BilibiliClient();
  const p1 = await client.getVideoInfo({ bvid: "BV1ab411c7mD" });
  assert.equal(p1.cid, 1001);
  assert.equal(p1.title, "合集总标题");

  const p2 = await client.getVideoInfo({ bvid: "BV1ab411c7mD" }, 2);
  assert.equal(p2.cid, 1002);
  assert.equal(p2.title, "合集总标题 - P2 第二幕");
});

test("BilibiliMediaProvider：缺凭据 401、无效链接 400、分 P 选择、短链、自定义标签与凭据续期", async () => {
  const { accounts, registry, roomId, host, viewerGuest, viewerUser } = makeRoomSetup();
  accounts.setProviders("alice", [{ id: "bili-custom", kind: "bilibili", label: "我的大会员" }]);

  let failInfo = false;
  let renewOnPrepare = false;

  const mockProvider = new BilibiliMediaProvider({
    accounts,
    prepareCredential: async (cred) => {
      if (renewOnPrepare) {
        return { credential: { ...cred, sessdata: "renewed-sess" }, changed: true };
      }
      return { credential: cred, changed: false };
    },
    createClient: (cred) => {
      const client = new BilibiliClient({ cookie: `SESSDATA=${cred.sessdata}` });
      client.getVideoInfo = async (_ref, page) => {
        if (failInfo) throw new Error("B站接口超时");
        if (page === 2) {
          return { aid: 123, bvid: "BV1ab411c7mD", cid: 2222, title: "分P标题 - P2 第二集" };
        }
        return { aid: 123, bvid: "BV1ab411c7mD", cid: 1111, title: "分P标题" };
      };
      client.getPlayUrl = async (ref) => ({
        url: `https://xy1x2x3x4xy.mcdn.bilivideo.cn:8082/${ref.cid}.mp4`,
        audioUrl: `https://xy1x2x3x4xy.mcdn.bilivideo.cn:8082/${ref.cid}-audio.m4s`,
        timelength: 120,
        format: "mp4",
        quality: "1080P",
        directOk: true,
      });
      return client;
    },
  });
  const reg = new MediaProviderRegistry([mockProvider]);

  // 缺凭据 -> 401 BILI_AUTH_REQUIRED
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "bilibili", url: "BV1ab411c7mD" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 401 && err.code === "BILI_AUTH_REQUIRED",
  );

  // 非法输入 -> 400
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "bilibili", url: "https://example.com/not-bili.mp4" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: credFixture(), userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400,
  );

  // 短链跳转到 ?p=2 + 自定义标签 + 凭据续期
  globalThis.fetch = (async () =>
    new Response(null, {
      status: 302,
      headers: { Location: "https://www.bilibili.com/video/BV1ab411c7mD?p=2" },
    })) as typeof fetch;
  renewOnPrepare = true;

  const added = await reg.registerMedia(
    registry,
    { provider: "bilibili:bili-custom", url: "https://b23.tv/p2link" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: credFixture(), userAgent: "UA" },
  );
  assert.equal(added.name, "分P标题 - P2 第二集");
  assert.equal(added.provider, "我的大会员");
  assert.equal((added.biliCredential as BiliCredential).sessdata, "renewed-sess");
  assert.equal(registry.resolveMediaPath(roomId, added.mediaId)?.bilibili?.cid, 2222);

  // 即使上游 API 报错，续期后的凭据仍须随 ProviderError.extra 回传
  failInfo = true;
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "bilibili", url: "BV1ab411c7mD" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: credFixture(), userAgent: "UA" },
      ),
    (err: unknown) =>
      err instanceof ProviderError
      && err.status === 502
      && (err.extra?.biliCredential as BiliCredential | undefined)?.sessdata === "renewed-sess",
  );
  failInfo = false;
  renewOnPrepare = false;

  // 游客 grant -> 403 BILI_USER_REQUIRED
  await assert.rejects(
    () =>
      reg.grantMedia(registry, {
        roomId,
        mediaId: added.mediaId,
        member: viewerGuest,
        biliCredential: null,
        userAgent: "UA",
        issueStreamUrl: () => "/unused",
      }),
    (err: unknown) => err instanceof ProviderError && err.status === 403 && err.code === "BILI_USER_REQUIRED",
  );

  // 登录观众 grant -> 返回直连 mcdn 地址，不走 /stream 代理
  const granted = await reg.grantMedia(registry, {
    roomId,
    mediaId: added.mediaId,
    member: viewerUser,
    biliCredential: credFixture(),
    userAgent: "UA",
    issueStreamUrl: () => {
      throw new Error("B 站直连不应签发流代理票据");
    },
  });
  assert.ok(granted);
  assert.equal(granted.direct, true);
  assert.match(granted.url, /mcdn\.bilivideo\.cn:8082\/2222\.mp4/);
  assert.match(granted.audioUrl ?? "", /mcdn\.bilivideo\.cn:8082\/2222-audio\.m4s/);
});

// ── OpenListMediaProvider ──────────────────────────────────────────

test("OpenListMediaProvider：路径/权限校验、多 provider 隔离注册与字幕去重、401 重登、invalidateUser 与 grant", async () => {
  const { accounts, registry, roomId, host, viewerUser } = makeRoomSetup();
  accounts.setProviders("alice", [
    { id: "ol1", kind: "openlist", label: "家用 NAS", baseUrl: "https://nas.example.com", username: "u1", password: "p1" },
    { id: "ol2", kind: "openlist", label: "云端备份", baseUrl: "https://bak.example.com", username: "u2", password: "p2" },
  ]);

  let loginCount = 0;
  let failOnceWith401 = false;

  const olProvider = new OpenListMediaProvider({
    accounts,
    clientFactory: (baseUrl) => {
      const stub = {
        async login() {
          loginCount++;
          return { token: `tok-${loginCount}` };
        },
        async listDir(dirPath: string) {
          if (failOnceWith401) {
            failOnceWith401 = false;
            throw new OpenListAdapterError({ kind: "api", message: "expired", apiCode: 401, httpStatus: 401 });
          }
          return {
            content: [{ name: "movie.mkv", path: `${dirPath === "/" ? "" : dirPath}/movie.mkv`, is_dir: false, size: 1024 }],
            total: 1,
          };
        },
        async search(keywords: string) {
          return {
            content: [{ name: `${keywords}-hit.mkv`, parent: "/movies", is_dir: false, size: 2048 }],
            total: 1,
          };
        },
        async getFile(filePath: string) {
          const base = baseUrl.includes("bak") ? "bak-cdn" : "nas-cdn";
          const subName = baseUrl.includes("bak") ? "bak-sub.srt" : "nas-sub.srt";
          return {
            name: filePath.split("/").pop() || "video.mkv",
            size: 100_000,
            is_dir: false,
            raw_url: `https://${base}.example.com${filePath}`,
            related: [{ name: subName, size: 512, is_dir: false }],
          };
        },
      };
      return stub as unknown as OpenListClient;
    },
  });
  const direct = new DirectMediaProvider();
  const reg = new MediaProviderRegistry([direct, olProvider]);

  // 路径校验在登录/owner 校验前先拦截
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "ol1", path: "" },
        { roomId, member: host, authUser: null, isRoomOwner: false, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400,
  );
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "ol1", path: "/../secret.mkv" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400,
  );

  // 未传 authUser -> 401；非房主 -> 403；不存在的 provider -> 403
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "ol1", path: "/movies/a.mkv" },
        { roomId, member: host, authUser: null, isRoomOwner: false, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 401,
  );
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "ol1", path: "/movies/a.mkv" },
        { roomId, member: host, authUser: "bob", isRoomOwner: false, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 403,
  );
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "ol-missing", path: "/movies/a.mkv" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 403,
  );

  // 同路径在 ol1 和 ol2 分别注册，不应互相覆盖或碰撞
  globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
  const r1 = await reg.registerMedia(
    registry,
    { provider: "ol1", path: "/movies/a.mkv" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  const r2 = await reg.registerMedia(
    registry,
    { provider: "ol2", path: "/movies/a.mkv" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.notEqual(r1.mediaId, r2.mediaId);
  assert.equal(r1.provider, "家用 NAS");
  assert.equal(r2.provider, "云端备份");
  assert.deepEqual(r1.related.map((s) => s.name), ["nas-sub.srt"]);
  assert.deepEqual(r2.related.map((s) => s.name), ["bak-sub.srt"]);

  // 重复注册 ol1 /movies/a.mkv：应返回 duplicate=true 且仅包含 ol1 字幕，不串 ol2 字幕
  const r1Dup = await reg.registerMedia(
    registry,
    { provider: "ol1", path: "/movies/a.mkv" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.equal(r1Dup.mediaId, r1.mediaId);
  assert.equal(r1Dup.duplicate, true);
  assert.deepEqual(r1Dup.related.map((s) => s.name), ["nas-sub.srt"]);

  // 注册直链后再重复注册直链：related 必须为空，不能带上房间里的 OpenList 字幕
  const d1 = await reg.registerMedia(
    registry,
    { provider: "direct", name: "直链片", url: "https://example.com/clip.mp4" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  const d1Dup = await reg.registerMedia(
    registry,
    { provider: "direct", url: "https://example.com/clip.mp4" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.equal(d1Dup.mediaId, d1.mediaId);
  assert.equal(d1Dup.duplicate, true);
  assert.deepEqual(d1Dup.related, []);

  // browse 首次遇 401 自动清除缓存重登并重试，search 正常工作
  const loginsBefore = loginCount;
  failOnceWith401 = true;
  const dirRes = await olProvider.browse("alice", "ol1", "/movies", 1);
  assert.equal(loginCount, loginsBefore + 1);
  assert.equal(dirRes.parent, "/");
  assert.equal(dirRes.content[0]?.name, "movie.mkv");

  const searchRes = await olProvider.search("alice", "ol1", "demo", "/", 1);
  assert.equal(searchRes.content[0]?.name, "demo-hit.mkv");

  // invalidateUser 清除缓存后再次访问会触发重新登录
  const loginsBeforeInvalidate = loginCount;
  olProvider.invalidateUser("alice");
  await olProvider.browse("alice", "ol1", "/", 1);
  assert.equal(loginCount, loginsBeforeInvalidate + 1);

  // grant 签发 /stream 票据并传入正确的 referer / fileName
  let issuedReferer = "";
  let issuedFile = "";
  const grant = await reg.grantMedia(registry, {
    roomId,
    mediaId: r1.mediaId,
    member: viewerUser,
    biliCredential: null,
    userAgent: "TestPlayer/1.0",
    issueStreamUrl: (p) => {
      issuedReferer = p.referer ?? "";
      issuedFile = p.fileName ?? "";
      return `/api/rooms/${p.roomId}/media/${p.mediaId}/stream?ticket=t-ol1`;
    },
  });
  assert.ok(grant);
  assert.equal(grant.url, `/api/rooms/${roomId}/media/${r1.mediaId}/stream?ticket=t-ol1`);
  assert.equal(issuedReferer, "https://nas.example.com/");
  assert.equal(issuedFile, "a.mkv");
});

// ── MediaProviderRegistry 智能分发与前端 media-input 纯函数 ──────────

test("MediaProviderRegistry：provider=auto 自动识别链接并拒绝未知输入", async () => {
  const { accounts, registry, roomId, host } = makeRoomSetup();
  assert.equal(detectProviderFromUrl("https://www.bilibili.com/video/BV1xx411c7mD"), "bilibili");
  assert.equal(detectProviderFromUrl("https://b23.tv/xyz"), "bilibili");
  assert.equal(detectProviderFromUrl("https://cdn.example.com/movie.mp4"), "direct");
  assert.equal(detectProviderFromUrl("ftp://cdn.example.com/movie.mp4"), null);

  const direct = new DirectMediaProvider();
  const bili = new BilibiliMediaProvider({ accounts });
  const ol = new OpenListMediaProvider({ accounts });
  const reg = new MediaProviderRegistry([direct, bili, ol]);

  // provider="auto" + 直链
  const autoDirect = await reg.registerMedia(
    registry,
    { provider: "auto", url: "https://cdn.example.com/auto.mp4" },
    { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
  );
  assert.equal(autoDirect.provider, "直链");
  assert.equal(autoDirect.name, "auto.mp4");

  // provider="auto" + B 站 BV 号 -> 进入 BilibiliMediaProvider（缺凭据报 401）
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "auto", url: "BV1xx411c7mD" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 401 && err.code === "BILI_AUTH_REQUIRED",
  );

  // provider="auto" + 无法识别内容 -> 400
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "auto", url: "ftp://bad.example/x.mp4" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400,
  );

  // 缺 provider 且带 path -> 400
  await assert.rejects(
    () =>
      reg.registerMedia(
        registry,
        { provider: "", path: "/movies/a.mkv" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400 && err.message.includes("缺少 provider"),
  );

  // 未注册任何匹配 provider -> 400 不支持的视频来源
  const emptyReg = new MediaProviderRegistry([]);
  await assert.rejects(
    () =>
      emptyReg.registerMedia(
        registry,
        { provider: "direct", url: "https://cdn.example.com/a.mp4" },
        { roomId, member: host, authUser: "alice", isRoomOwner: true, biliCredential: null, userAgent: "UA" },
      ),
    (err: unknown) => err instanceof ProviderError && err.status === 400 && err.message.includes("不支持"),
  );
});

test("前端 media-input 工具函数：detectInputKind、inferDirectTitleFromUrl 与 normalizeOpenListPath", () => {
  assert.equal(detectInputKind("https://www.bilibili.com/video/BV1xx411c7mD?p=2"), "bilibili");
  assert.equal(detectInputKind("https://b23.tv/short1"), "bilibili");
  assert.equal(detectInputKind("BV1xx411c7mD"), "bilibili");
  assert.equal(detectInputKind("ep12345"), "bilibili");
  assert.equal(detectInputKind("https://cdn.example.com/demo.mp4"), "direct");
  assert.equal(detectInputKind("/movies/a.mkv"), "openlist-path");
  assert.equal(detectInputKind("   "), null);
  assert.equal(detectInputKind("random text"), null);

  assert.equal(inferDirectTitleFromUrl("https://cdn.example.com/a/b/%E6%B5%8B%E8%AF%95.mkv?v=1"), "测试.mkv");
  assert.equal(inferDirectTitleFromUrl("https://cdn.example.com/"), "");
  assert.equal(inferDirectTitleFromUrl("ftp://cdn.example.com/a.mp4"), "");

  assert.equal(normalizeOpenListPath("  movies/a.mkv "), "/movies/a.mkv");
  assert.equal(normalizeOpenListPath("/movies/a.mkv"), "/movies/a.mkv");
  assert.equal(normalizeOpenListPath("https://example.com/a.mp4"), "https://example.com/a.mp4");
  assert.equal(normalizeOpenListPath("   "), "");
});
