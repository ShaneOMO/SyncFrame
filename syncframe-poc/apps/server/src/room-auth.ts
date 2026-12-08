/**
 * P3 房间鉴权与媒体受控映射。
 *
 * 职责：
 * - 房间注册：POST /api/rooms 生成 roomId + 观众邀请码 inviteCode，创建者成为房主成员；
 * - 成员会话：join 按账户/游客身份签发 memberToken（随机、12h 有效）；
 *   房主只由 hostUser 判定，登录名由账户令牌决定，WebSocket 使用同一成员记录入场；
 * - 媒体受控映射：房主通过 POST /api/rooms/:id/media 把 OpenList 路径注册为
 *   不透明 mediaId（m_<base36>）；WebSocket 只广播 mediaId，永不出现 URL/路径；
 * - 短期媒体访问凭证：GET .../media/:mediaId/grant 校验「是该房间成员 + mediaId 已注册」后，
 *   用服务端 OpenList 会话解析出最终媒体地址返回；按 (member, mediaId) 缓存 60s；
 *   OpenList 管理令牌只在服务端内存，绝不进入 WS/日志/响应。
 *
 * 安全约定（P3 通过门槛的证据）：
 * - 令牌、签名 URL、OpenList 路径不写入任何日志（audit 只记 roomId/mediaId/clientId/动作）；
 * - 浏览/搜索接口仅房主可用（观众不能浏览未授权目录）；
 * - grant 校验 mediaId 属于该房间（跨房间 mediaId 一律 404，不暴露存在性）；
 * - viewer 令牌注册媒体 → 403；未知/过期令牌 → 401；URL 中的 sign 参数不回显给非授权路径。
 */

import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Store } from "./store.ts";

/** 成员令牌有效期：12h（刷新页面/短期断网重连在窗口内免登录）。 */
export const MEMBER_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
/** 默认房间有效期：7 天无人活动或 7 天无影片列表则自动清理。 */
export const DEFAULT_ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** grant 结果服务端缓存：同一成员同一 mediaId 60s 内直接复用（签名 URL 短时稳定）。 */
const GRANT_CACHE_MS = 60_000;
/** 客户端拿到的 expiresInSec 提示：到期前应重新 grant（刷新签名）。 */
export const GRANT_TTL_SEC = 600;
/** 房间邀请码：8 位大写字母数字（去掉易混淆字符）。M2：6→8 位，配合限流使爆破可忽略。 */
const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** 外挂字幕扩展名：与视频一同自动注册，走同一 grant 授权路径（P3 任务 8）。 */
const SUBTITLE_EXTS = new Set([".srt", ".ass", ".ssa", ".vtt"]);

export type Role = "host" | "viewer";
export type MemberKind = "user" | "guest";
export type RoomExpiryReason = "inactive" | "no-media";

export interface RoomExpiryInfo {
  ttlMs: number;
  expiresAt: number;
  expiryReason: RoomExpiryReason;
  active: boolean;
}

export interface JoinIdentity {
  username?: string;
  guestName?: string;
  inviteCode?: string;
}

export type JoinRoomResult =
  | { ok: true; room: RoomRecord; member: MemberRecord }
  | { ok: false; reason: "room-not-found" | "invite-required" | "invite-invalid" };

export interface MediaEntry {
  mediaId: string;
  /** OpenList 文件路径（仅服务端持有，不外发）。直链条目此字段为空字符串。 */
  path: string;
  name: string;
  size: number;
  registeredBy: string;
  registeredAt: number;
  /** 来源 provider 标签（直链 / OpenList / 用户自定义 provider 名），用于播放列表展示。 */
  provider: string;
  /** 直链 provider：最终地址（成员经 grant 拿到；仅服务端持有，不进 WS/日志）。 */
  directUrl?: string;
  /** 房主私有 OpenList provider 的所有者（用户名）+ providerId；grant 时用该用户的凭据解析。 */
  providerOwner?: string;
  providerId?: string;
  /** Bilibili provider：BV 号 + 分 P cid + aid（普通视频）；番剧另带 epId（仅服务端持有）。 */
  bilibili?: { bvid?: string; cid: number; aid?: number; epId?: number };
}

export interface RelatedEntry {
  mediaId: string;
  name: string;
  size: number;
}

export interface MemberRecord {
  token: string;
  clientId: string;
  name: string;
  role: Role;
  kind: MemberKind;
  username: string | null;
  expiresAt: number;
  joinedAt: number;
}

export interface RoomRecord {
  roomId: string;
  /** 房间名（展示用，与房主昵称解耦；房主可改）。 */
  roomName: string;
  /** 邀请码：null 表示公开房间，任何用户都可直接进入。 */
  inviteCode: string | null;
  createdAt: number;
  /** 最近一次成员活动（加入/授权/WS）：注册表清扫据此判断无人闲置。 */
  lastActiveAt: number;
  /** 播放列表（不含仅附带的字幕）自何时起为空；null 表示当前已有视频。 */
  mediaEmptySince: number | null;
  hostClientId: string;
  /** 房主昵称（房间列表展示，= 创建者用户名）。 */
  hostName: string;
  /** 创建者账户（用户名）：provider 媒体操作只允许房主本人账户（游客无权创建房间）。 */
  hostUser: string;
  media: Map<string, MediaEntry>;
  members: Map<string, MemberRecord>; // key = memberToken
}

export interface GrantResult {
  url: string;
  name: string;
  size: number;
  expiresInSec: number;
  cached: boolean;
  /** B 站独立音轨地址（直连或反代）。 */
  audioUrl?: string;
  /** 直连不可用时前端回落的地址。 */
  fallbackUrl?: string;
  fallbackAudioUrl?: string;
  /** true = 浏览器直连（服务器不耗带宽）。 */
  direct?: boolean;
}

/** resolve 回调返回的媒体地址集合（B 站需要音轨与回落地址）。 */
export interface ResolvedMedia {
  url: string;
  name: string;
  size: number;
  audioUrl?: string;
  fallbackUrl?: string;
  fallbackAudioUrl?: string;
  direct?: boolean;
}

export interface RegisterMediaExt {
  provider?: string;
  directUrl?: string;
  providerOwner?: string;
  providerId?: string;
  bilibili?: { bvid?: string; cid: number; aid?: number; epId?: number };
}

interface GrantCacheEntry {
  at: number;
  roomId: string;
  mediaId: string;
  resolved: ResolvedMedia;
}

export interface AuditEvent {
  roomId: string;
  action: string;
  clientId?: string;
  mediaId?: string;
  detail?: string;
}

export interface RoomRegistryOptions {
  now?: () => number;
  onAudit?: (ev: AuditEvent) => void;
  /** 管理员判定（用于房间列表的删除权限标记）。 */
  isAdmin?: (username: string) => boolean;
  /** 共享 SQLite 存储实例（优先于 dataDir，由调用方统一管理生命周期）。 */
  store?: Store | null;
  /** 持久化目录：房间（含成员令牌/邀请码/媒体映射）经 store.ts 落盘 <dataDir>/syncframe.db，
   *  重启恢复（首次启动自动从旧的 rooms.json 迁移）。 */
  dataDir?: string | null;
  /** 房间有效期（毫秒），默认 7 天（DEFAULT_ROOM_TTL_MS）。 */
  roomTtlMs?: number;
}

function makeInviteCode(): string {
  const bytes = randomBytes(8);
  let code = "";
  for (let i = 0; i < 8; i++) code += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  return code;
}

function makeMediaId(): string {
  return `m_${randomBytes(6).toString("base64url").replace(/[-_]/g, "x").slice(0, 8).toLowerCase()}`;
}

/** 文件名扩展名（小写，含点），如 ".mkv"。 */
function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
}

function roomNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

function hasVideoMedia(media: Map<string, MediaEntry>): boolean {
  for (const entry of media.values()) {
    if (!SUBTITLE_EXTS.has(extOf(entry.name))) return true;
  }
  return false;
}

/**
 * 根据房间名（NFKC + 小写）与邀请码（大写；公开房为 null）确定性派生 RFC 9562 UUIDv8 roomId。
 * 房间到期清理或被删后，以同样的房间名与邀请码重建即可获得完全一致的 roomId 与邀请链接。
 */
export function deriveRoomId(roomName: string, inviteCode: string | null): string {
  const nameKey = roomNameKey(roomName.trim().slice(0, 24));
  const scope = inviteCode === null ? "public" : `invite\0${inviteCode.trim().toUpperCase()}`;
  const hash = createHash("sha256").update(`syncframe-room-v1\0${scope}\0${nameKey}`).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class RoomRegistry {
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly now: () => number;
  private readonly onAudit: (ev: AuditEvent) => void;
  private readonly isAdmin?: (username: string) => boolean;
  private readonly store: Store | null;
  private readonly ownsStore: boolean;
  private readonly roomTtlMs: number;

  constructor(opts: RoomRegistryOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.onAudit = opts.onAudit ?? (() => {});
    this.isAdmin = opts.isAdmin;
    this.roomTtlMs = opts.roomTtlMs && opts.roomTtlMs > 0 ? opts.roomTtlMs : DEFAULT_ROOM_TTL_MS;
    if (opts.store !== undefined) {
      this.store = opts.store;
      this.ownsStore = false;
    } else if (opts.dataDir) {
      this.store = new Store(opts.dataDir);
      this.ownsStore = true;
    } else {
      this.store = null;
      this.ownsStore = false;
    }
    if (!this.store) return;
    for (const r of this.store.loadRooms()) {
      const media = new Map((r.media ?? []) as [string, MediaEntry][]);
      const mediaEmptySince = hasVideoMedia(media) ? null : (r.mediaEmptySince ?? r.lastActiveAt);
      this.rooms.set(r.roomId, {
        roomId: r.roomId,
        // 兼容旧版数据：无 roomName 的旧房间回落为房主名（旧版两者本就是同一字段）。
        roomName: r.roomName ?? r.hostName,
        // 兼容旧版数据：inviteCode 缺省视为已生成（旧版必然有值）。
        inviteCode: r.inviteCode ?? null,
        createdAt: r.createdAt,
        lastActiveAt: r.lastActiveAt,
        mediaEmptySince,
        hostClientId: r.hostClientId,
        hostName: r.hostName,
        hostUser: r.hostUser,
        media,
        members: new Map(((r.members ?? []) as [string, MemberRecord][]).map(([token, member]) => {
          const isOwner = member.clientId === r.hostClientId || member.username === r.hostUser;
          return [token, {
            ...member,
            role: isOwner ? "host" : "viewer",
            kind: member.kind ?? (isOwner ? "user" : "guest"),
            username: member.username ?? (isOwner ? r.hostUser : null),
            name: isOwner ? r.hostUser : member.name,
          }] as [string, MemberRecord];
        })),
      });
    }
  }

  getRoomTtlMs(): number {
    return this.roomTtlMs;
  }

  /**
   * 按需单条同步落盘；未配置 store 时为无操作。
   * 注意：为支持重启后房主/成员用原令牌恢复，成员令牌会随房间一起持久化
   * （不含任何 B 站凭据）；该文件因此同样需要保持私有。
   */
  private persistRoom(r: RoomRecord): void {
    if (!this.store) return;
    try {
      this.store.putRoom({
        roomId: r.roomId,
        roomName: r.roomName,
        inviteCode: r.inviteCode,
        createdAt: r.createdAt,
        lastActiveAt: r.lastActiveAt,
        mediaEmptySince: r.mediaEmptySince,
        hostClientId: r.hostClientId,
        hostName: r.hostName,
        hostUser: r.hostUser,
        media: [...r.media.entries()],
        members: [...r.members.entries()],
      });
    } catch (err) {
      console.warn(`[store] 房间落盘失败: ${err instanceof Error ? err.message : err}`);
    }
  }

  private deletePersistedRoom(roomId: string): void {
    if (!this.store) return;
    try {
      this.store.deleteRoom(roomId);
    } catch (err) {
      console.warn(`[store] 删除房间落盘失败: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** 关闭底层存储连接（仅自有 Store 实例时关闭；测试清理临时目录前调用）。 */
  close(): void {
    if (this.ownsStore) this.store?.close();
  }

  audit(ev: AuditEvent): void {
    this.onAudit(ev);
  }

  roomCount(): number {
    return this.rooms.size;
  }

  roomIds(): string[] {
    return [...this.rooms.keys()];
  }

  peek(roomId: string): RoomRecord | undefined {
    return this.rooms.get(roomId);
  }

  static readonly INVITE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{3,15}$/;

  private unusedInviteCode(): string {
    let code = makeInviteCode();
    while (this.roomIdForInvite(code)) code = makeInviteCode();
    return code;
  }

  roomIdForInvite(inviteCode: string): string | null {
    const code = inviteCode.trim().toUpperCase();
    if (!code) return null;
    return [...this.rooms.values()].find((room) => room.inviteCode === code)?.roomId ?? null;
  }

  private roomNameTaken(name: string, exceptRoomId?: string): boolean {
    const key = roomNameKey(name);
    return [...this.rooms.values()].some((room) => room.roomId !== exceptRoomId && roomNameKey(room.roomName) === key);
  }

  createRoom(hostUser: string, opts: { inviteCode?: string; noInvite?: boolean; roomName?: string } = {}): {
    room: RoomRecord;
    member: MemberRecord;
  } {
    const username = hostUser.trim();
    const roomName = (opts.roomName ?? "").trim().slice(0, 24);
    if (!username || !roomName) throw new Error("房间名不能为空");
    if (this.roomNameTaken(roomName)) throw new Error(`房间名 ${roomName} 已被占用`);
    let inviteCode: string | null;
    if (opts.inviteCode !== undefined) {
      inviteCode = opts.inviteCode.toUpperCase();
      if (!RoomRegistry.INVITE_CODE_RE.test(inviteCode)) throw new Error("邀请码需为 4-16 位字母/数字（可含连字符）");
      if (this.roomIdForInvite(inviteCode)) throw new Error("邀请码已被占用");
    } else {
      inviteCode = opts.noInvite ? null : this.unusedInviteCode();
    }
    let roomId = deriveRoomId(roomName, inviteCode);
    // 碰撞防护：仅当在世房间改名且轮换邀请码后，原 (roomName, inviteCode) 仍与在世 roomId 冲突时才回退随机 UUID。
    while (this.rooms.has(roomId)) roomId = randomUUID();
    const now = this.now();
    const room: RoomRecord = {
      roomId,
      roomName,
      inviteCode,
      createdAt: now,
      lastActiveAt: now,
      mediaEmptySince: now,
      hostClientId: randomUUID(),
      hostName: username,
      hostUser: username,
      media: new Map(),
      members: new Map(),
    };
    this.rooms.set(roomId, room);
    const member = this.issueMember(room, { username });
    this.persistRoom(room);
    this.audit({ roomId, action: "room:create", clientId: member.clientId });
    return { room, member };
  }

  private issueMember(room: RoomRecord, identity: JoinIdentity): MemberRecord {
    const username = identity.username?.trim() || null;
    const isOwner = username === room.hostUser;
    const previous = username
      ? [...room.members.values()].find((member) => member.username === username)
      : undefined;
    if (previous && previous.expiresAt > this.now()) {
      previous.role = isOwner ? "host" : "viewer";
      previous.kind = "user";
      previous.name = username!;
      previous.expiresAt = this.now() + MEMBER_TOKEN_TTL_MS;
      room.lastActiveAt = this.now();
      return previous;
    }
    if (previous) room.members.delete(previous.token);
    const guestSuffix = randomBytes(3).toString("hex").toUpperCase();
    const member: MemberRecord = {
      token: randomBytes(32).toString("base64url"),
      clientId: isOwner ? room.hostClientId : previous?.clientId ?? randomUUID(),
      name: username ?? (identity.guestName?.trim().slice(0, 24) || `游客-${guestSuffix}`),
      role: isOwner ? "host" : "viewer",
      kind: username ? "user" : "guest",
      username,
      expiresAt: this.now() + MEMBER_TOKEN_TTL_MS,
      joinedAt: previous?.joinedAt ?? this.now(),
    };
    room.members.set(member.token, member);
    room.lastActiveAt = this.now();
    return member;
  }

  joinRoom(roomId: string, identity: JoinIdentity): JoinRoomResult {
    const room = this.rooms.get(roomId.toLowerCase());
    if (!room) return { ok: false, reason: "room-not-found" };
    const isOwner = identity.username === room.hostUser;
    if (!isOwner && room.inviteCode !== null) {
      if (!identity.inviteCode) return { ok: false, reason: "invite-required" };
      if (identity.inviteCode.trim().toUpperCase() !== room.inviteCode) return { ok: false, reason: "invite-invalid" };
    }
    const member = this.issueMember(room, identity);
    this.persistRoom(room);
    this.audit({ roomId: room.roomId, action: member.role === "host" ? "room:enter-owner" : "room:enter", clientId: member.clientId });
    return { ok: true, room, member };
  }

  /** 轮换邀请码：旧邀请码立即失效（=撤销尚未使用的邀请），在房成员不受影响。 */
  rotateInvite(
    roomId: string,
    member: MemberRecord,
  ): { ok: true; inviteCode: string } | { ok: false; reason: "not-host" | "no-room" | "no-invite" } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, reason: "no-room" };
    if (room.inviteCode === null) return { ok: false, reason: "no-invite" };
    if (member.role !== "host" || member.clientId !== room.hostClientId) {
      return { ok: false, reason: "not-host" };
    }
    room.inviteCode = this.unusedInviteCode();
    room.lastActiveAt = this.now();
    this.persistRoom(room);
    this.audit({ roomId, action: "room:rotate-invite", clientId: member.clientId });
    return { ok: true, inviteCode: room.inviteCode };
  }

  /** 修改房间名（仅房主；不影响内部 GUID 和邀请码）。 */
  renameRoom(
    roomId: string,
    member: MemberRecord,
    roomName: string,
  ): { ok: true } | { ok: false; reason: "not-host" | "no-room" | "bad-name" | "name-taken" } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, reason: "no-room" };
    if (member.role !== "host" || member.clientId !== room.hostClientId) {
      return { ok: false, reason: "not-host" };
    }
    const name = roomName.trim().slice(0, 24);
    if (!name) return { ok: false, reason: "bad-name" };
    if (this.roomNameTaken(name, roomId)) return { ok: false, reason: "name-taken" };
    room.roomName = name;
    room.lastActiveAt = this.now();
    this.persistRoom(room);
    this.audit({ roomId, action: "room:rename", clientId: member.clientId });
    return { ok: true };
  }

  /** 校验成员令牌：返回成员记录；未知/过期返回 null。 */
  authenticate(roomId: string, token: string | null): MemberRecord | null {
    if (!token) return null;
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const member = room.members.get(token);
    if (!member) return null;
    if (member.expiresAt <= this.now()) {
      room.members.delete(token);
      this.persistRoom(room);
      this.audit({ roomId, action: "auth:token-expired", clientId: member.clientId });
      return null;
    }
    const isOwner = member.username === room.hostUser;
    member.role = isOwner ? "host" : "viewer";
    member.kind = member.username ? "user" : "guest";
    if (member.username) member.name = member.username;
    return member;
  }

  /** 注册媒体额外信息（provider 标签、直链 URL、OpenList 所有者与 id、B 站标识）。 */
  registerMedia(
    roomId: string,
    member: MemberRecord,
    path: string,
    meta: { name: string; size: number },
    related: { name: string; size: number }[] = [],
    ext: RegisterMediaExt = {},
  ): { mediaId: string; related: RelatedEntry[]; duplicate?: boolean } | { error: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { error: "房间不存在" };
    if (member.role !== "host" || member.clientId !== room.hostClientId) {
      return { error: "只有房主可以添加视频" };
    }
    if (ext.directUrl !== undefined) {
      let u: URL;
      try {
        u = new URL(ext.directUrl);
      } catch {
        return { error: "非法直链地址" };
      }
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) {
        return { error: "非法直链地址" };
      }
    } else if (ext.bilibili !== undefined) {
      const b = ext.bilibili;
      const validBv = b.bvid !== undefined && /^BV1[a-zA-Z0-9]{9}$/.test(b.bvid);
      if ((!validBv && !(b.epId && b.epId > 0)) || !Number.isInteger(b.cid) || b.cid <= 0) {
        return { error: "非法 bilibili 视频标识" };
      }
    } else if (!path.startsWith("/") || path.split("/").includes("..")) {
      return { error: "非法路径" };
    }
    // 同一文件/同一地址/同一视频重复注册：复用既有 mediaId（幂等，防重复添加）。
    for (const entry of room.media.values()) {
      const same = ext.directUrl !== undefined
        ? entry.directUrl === ext.directUrl
        : ext.bilibili !== undefined
          ? entry.bilibili?.epId && ext.bilibili.epId
            ? entry.bilibili.epId === ext.bilibili.epId
            : entry.bilibili?.bvid === ext.bilibili.bvid && entry.bilibili?.cid === ext.bilibili.cid
          : entry.path === path
            && (entry.providerId ?? "") === (ext.providerId ?? "")
            && (entry.providerOwner ?? "") === (ext.providerOwner ?? "");
      if (same) {
        room.lastActiveAt = this.now();
        return { mediaId: entry.mediaId, related: this.relatedEntries(room, entry.mediaId), duplicate: true };
      }
    }
    const mediaId = makeMediaId();
    room.media.set(mediaId, {
      mediaId,
      path,
      name: meta.name,
      size: meta.size,
      registeredBy: member.clientId,
      registeredAt: this.now(),
      provider: ext.provider ?? "OpenList",
      ...(ext.directUrl !== undefined ? { directUrl: ext.directUrl } : {}),
      ...(ext.providerOwner ? { providerOwner: ext.providerOwner, providerId: ext.providerId } : {}),
      ...(ext.bilibili ? { bilibili: ext.bilibili } : {}),
    });
    this.audit({ roomId, action: "media:register", clientId: member.clientId, mediaId });
    // 外挂字幕与视频同目录（fs/get related），自动注册并走同一 grant 路径（P3 任务 8）。
    const registered: RelatedEntry[] = [];
    for (const r of related) {
      if (!SUBTITLE_EXTS.has(extOf(r.name))) continue;
      const dirPrefix = path.slice(0, path.lastIndexOf("/") + 1);
      const subPath = `${dirPrefix}${r.name}`;
      let subId: string;
      const existing = [...room.media.values()].find(
        (e) =>
          e.path === subPath
          && (e.providerId ?? "") === (ext.providerId ?? "")
          && (e.providerOwner ?? "") === (ext.providerOwner ?? ""),
      );
      if (existing) {
        subId = existing.mediaId;
      } else {
        subId = makeMediaId();
        room.media.set(subId, {
          mediaId: subId,
          path: subPath,
          name: r.name,
          size: r.size,
          registeredBy: member.clientId,
          registeredAt: this.now(),
          provider: ext.provider ?? "OpenList",
          ...(ext.providerOwner ? { providerOwner: ext.providerOwner, providerId: ext.providerId } : {}),
        });
        this.audit({ roomId, action: "media:register-subtitle", clientId: member.clientId, mediaId: subId });
      }
      registered.push({ mediaId: subId, name: r.name, size: r.size });
    }
    room.lastActiveAt = this.now();
    if (hasVideoMedia(room.media)) room.mediaEmptySince = null;
    this.persistRoom(room);
    return { mediaId, related: registered, duplicate: false };
  }

  private relatedEntries(room: RoomRecord, videoMediaId: string): RelatedEntry[] {
    const video = room.media.get(videoMediaId);
    if (!video || !video.path.startsWith("/")) return [];
    const dir = video.path.slice(0, video.path.lastIndexOf("/") + 1);
    const inSameDir = (p: string): boolean =>
      p.startsWith("/") && p.startsWith(dir) && !p.slice(dir.length).includes("/");
    return [...room.media.values()]
      .filter(
        (e) =>
          SUBTITLE_EXTS.has(extOf(e.name))
          && inSameDir(e.path)
          && (e.providerId ?? "") === (video.providerId ?? "")
          && (e.providerOwner ?? "") === (video.providerOwner ?? ""),
      )
      .map((e) => ({ mediaId: e.mediaId, name: e.name, size: e.size }));
  }

  /** 解析 mediaId → 条目（仅服务端内部使用）。 */
  resolveMediaPath(roomId: string, mediaId: string): MediaEntry | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return room.media.get(mediaId) ?? null;
  }

  /** 房间是否仍有该 clientId 的成员（M3：/stream 票据校验成员未被撤销）。 */
  hasMemberClient(roomId: string, clientId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const now = this.now();
    for (const m of room.members.values()) {
      if (m.clientId === clientId && m.expiresAt > now) return true;
    }
    return false;
  }

  /** 房间是否由该账户创建（provider 媒体操作的归属校验）。 */
  isRoomOwner(roomId: string, username: string): boolean {
    return this.rooms.get(roomId)?.hostUser === username;
  }

  /** 房间媒体清单（成员可见：mediaId + 文件名 + 类型 + provider 标签；不含路径/URL）。 */
  listMedia(roomId: string): { mediaId: string; name: string; size: number; kind: "video" | "subtitle"; provider: string }[] | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return [...room.media.values()].map((e) => ({
      mediaId: e.mediaId,
      name: e.name,
      size: e.size,
      kind: SUBTITLE_EXTS.has(extOf(e.name)) ? "subtitle" : "video",
      provider: e.provider,
    }));
  }

  /** 从播放列表移除媒体（仅房主调用方可用；字幕条目可单独删除，OpenList 视频删除会按规则联动清理外挂字幕）。 */
  removeMedia(roomId: string, mediaId: string, clientId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const entry = room.media.get(mediaId);
    if (!entry) return false;
    room.media.delete(mediaId);
    this.clearGrantCacheForMedia(roomId, mediaId);
    // 仅 OpenList 视频删除时联动清理同目录外挂字幕；直链/B 站条目 path 为空串，绝不能误删字幕。
    if (!SUBTITLE_EXTS.has(extOf(entry.name)) && entry.path.startsWith("/")) {
      const dir = entry.path.slice(0, entry.path.lastIndexOf("/") + 1);
      const inSameDir = (p: string): boolean =>
        p.startsWith("/") && p.startsWith(dir) && !p.slice(dir.length).includes("/");
      const hasOtherVideoInDir = [...room.media.values()].some(
        (other) => inSameDir(other.path) && !SUBTITLE_EXTS.has(extOf(other.name)),
      );
      const stem = entry.name.replace(/\.[^.]+$/, "").toLowerCase();
      const matchesStem = (subName: string): boolean => {
        const lower = subName.toLowerCase();
        const ext = extOf(subName);
        return lower === `${stem}${ext}` || lower.startsWith(`${stem}.`);
      };
      for (const [subId, sub] of [...room.media.entries()]) {
        if (inSameDir(sub.path) && SUBTITLE_EXTS.has(extOf(sub.name)) && (!hasOtherVideoInDir || matchesStem(sub.name))) {
          room.media.delete(subId);
          this.clearGrantCacheForMedia(roomId, subId);
          this.audit({ roomId, action: "media:remove", clientId, mediaId: subId });
        }
      }
    }
    room.lastActiveAt = this.now();
    if (!hasVideoMedia(room.media)) room.mediaEmptySince ??= this.now();
    this.persistRoom(room);
    this.audit({ roomId, action: "media:remove", clientId, mediaId });
    return true;
  }

  /** 刷新房间最后活动时间（如 WS 入场/消息/离开）；按需落盘。 */
  touchActivity(roomId: string, opts: { persist?: boolean } = {}): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.lastActiveAt = this.now();
    if (opts.persist) this.persistRoom(room);
  }

  private computeExpiry(room: RoomRecord, onlineCount: number): RoomExpiryInfo {
    const now = this.now();
    const ttlMs = this.roomTtlMs;
    const mediaDeadline = room.mediaEmptySince !== null ? room.mediaEmptySince + ttlMs : null;
    if (onlineCount > 0) {
      if (mediaDeadline !== null) {
        return { ttlMs, expiresAt: mediaDeadline, expiryReason: "no-media", active: false };
      }
      return { ttlMs, expiresAt: now + ttlMs, expiryReason: "inactive", active: true };
    }
    const inactiveDeadline = room.lastActiveAt + ttlMs;
    if (mediaDeadline !== null && mediaDeadline <= inactiveDeadline) {
      return { ttlMs, expiresAt: mediaDeadline, expiryReason: "no-media", active: false };
    }
    return { ttlMs, expiresAt: inactiveDeadline, expiryReason: "inactive", active: false };
  }

  /** 获取单个房间的有效期计算结果（用于成员会话/播放列表接口提示）。 */
  getRoomExpiry(roomId: string, onlineCount = 0): RoomExpiryInfo | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return this.computeExpiry(room, onlineCount);
  }

  /**
   * 清理过期房间：无人活动超过 TTL，或影片列表为空超过 TTL（任一满足即清理）。
   * 返回被清理的房间列表，供外层同步关闭在线 WS 与吊销流票据。
   */
  sweepExpiredRooms(onlineCountOf: (roomId: string) => number = () => 0): { roomId: string; reason: RoomExpiryReason }[] {
    const now = this.now();
    const expired: { roomId: string; reason: RoomExpiryReason }[] = [];
    for (const room of [...this.rooms.values()]) {
      const onlineCount = onlineCountOf(room.roomId);
      const inactiveExpired = onlineCount === 0 && now - room.lastActiveAt >= this.roomTtlMs;
      const noMediaExpired = room.mediaEmptySince !== null && now - room.mediaEmptySince >= this.roomTtlMs;
      if (!inactiveExpired && !noMediaExpired) continue;
      const reason: RoomExpiryReason =
        noMediaExpired && (!inactiveExpired || room.mediaEmptySince! <= room.lastActiveAt) ? "no-media" : "inactive";
      this.disposeRoom(room.roomId, `expired:${reason}`);
      expired.push({ roomId: room.roomId, reason });
    }
    return expired;
  }

  /** 大厅展示内部房间标识、房间名、房主昵称、在线人数、加入策略与到期信息。 */
  listRooms(
    viewer?: string,
    onlineCountOf: (roomId: string) => number = () => 0,
  ): {
    roomId: string;
    roomName: string;
    hostName: string;
    createdAt: number;
    lastActiveAt: number;
    memberCount: number;
    mediaCount: number;
    hasInvite: boolean;
    owned: boolean;
    deletable: boolean;
    roomTtlMs: number;
    expiresAt: number;
    expiryReason: RoomExpiryReason;
    expiryActive: boolean;
  }[] {
    return [...this.rooms.values()].map((r) => {
      const memberCount = onlineCountOf(r.roomId);
      const expiry = this.computeExpiry(r, memberCount);
      return {
        roomId: r.roomId,
        roomName: r.roomName,
        hostName: r.hostName,
        createdAt: r.createdAt,
        lastActiveAt: r.lastActiveAt,
        memberCount,
        mediaCount: r.media.size,
        hasInvite: r.inviteCode !== null,
        owned: viewer === r.hostUser,
        deletable: viewer !== undefined && (viewer === r.hostUser || this.isAdmin?.(viewer) === true),
        roomTtlMs: expiry.ttlMs,
        expiresAt: expiry.expiresAt,
        expiryReason: expiry.expiryReason,
        expiryActive: expiry.active,
      };
    });
  }

  isBilibiliMedia(roomId: string, mediaId: string): boolean {
    return Boolean(this.rooms.get(roomId)?.media.get(mediaId)?.bilibili);
  }

  /**
   * 签发/复用媒体访问凭证（grant）：
   * - 调用方必须已通过 authenticate（房间成员）；
   * - mediaId 必须是本房间已注册媒体（跨房间 → null，不暴露存在性）；
   * - resolve 由服务端完成（OpenList 令牌不出服务端），结果缓存 60s。
   */
  async grant(
    roomId: string,
    mediaId: string,
    member: MemberRecord,
    resolve: (entry: MediaEntry) => Promise<ResolvedMedia>,
    /** 缓存变体（如 B 站凭证指纹）：同一成员切换凭证后不复用旧结果。 */
    variant = "",
  ): Promise<GrantResult | null> {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const entry = room.media.get(mediaId);
    if (!entry) return null;
    const now = this.now();
    const cacheKey = `${roomId}:${member.clientId}:${mediaId}:${variant}`;
    const cached = this.grantCache.get(cacheKey);
    if (cached && cached.at > now - GRANT_CACHE_MS) {
      return { ...cached.resolved, expiresInSec: GRANT_TTL_SEC, cached: true };
    }
    // 直链 provider：地址即注册值，无需解析；私有 OpenList provider 的解析由调用方按 providerOwner 完成。
    const resolved: ResolvedMedia = entry.directUrl !== undefined
      ? { url: entry.directUrl, name: entry.name, size: entry.size }
      : await resolve(entry);
    if (this.grantCache.size > 500) {
      for (const [k, v] of this.grantCache) {
        if (v.at <= now - GRANT_CACHE_MS) this.grantCache.delete(k);
      }
    }
    this.grantCache.set(cacheKey, { at: this.now(), roomId, mediaId, resolved });
    room.lastActiveAt = this.now();
    // 审计不记录 URL/路径。
    this.audit({ roomId, action: "media:grant", clientId: member.clientId, mediaId });
    return { ...resolved, expiresInSec: GRANT_TTL_SEC, cached: false };
  }

  private readonly grantCache = new Map<string, GrantCacheEntry>();

  private clearGrantCacheForMedia(roomId: string, mediaId: string): void {
    for (const [k, v] of this.grantCache) {
      if (v.roomId === roomId && v.mediaId === mediaId) this.grantCache.delete(k);
    }
  }

  /** 房间回收（同步房间销毁/删除/过期清理时联动）。 */
  disposeRoom(roomId: string, detail?: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const [k, v] of this.grantCache) {
      if (v.roomId === roomId) this.grantCache.delete(k);
    }
    this.rooms.delete(roomId);
    this.deletePersistedRoom(roomId);
    this.audit({ roomId, action: "room:dispose", ...(detail ? { detail } : {}) });
  }
}

/** 令牌脱敏（日志用）：只留前 8 位指纹。 */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 8);
}
