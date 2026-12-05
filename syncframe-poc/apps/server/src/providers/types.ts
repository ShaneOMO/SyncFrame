import type { BiliCredential } from "../bilibili.ts";
import type { MediaEntry, MemberRecord, RegisterMediaExt, ResolvedMedia } from "../room-auth.ts";

export type MediaProviderKind = "direct" | "bilibili" | "openlist";

/**
 * Provider 层统一业务异常：携带 HTTP 状态码、可选错误码以及需要透传的附加字段
 * （例如 B 站续期后的 biliCredential）。
 */
export class ProviderError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly extra?: Record<string, unknown>;

  constructor(status: number, message: string, code?: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface RegisterMediaInput {
  provider: string;
  name?: string;
  url?: string;
  bvid?: string;
  path?: string;
}

export interface RegisterMediaContext {
  roomId: string;
  member: MemberRecord;
  authUser: string | null;
  isRoomOwner: boolean;
  biliCredential: BiliCredential | null;
  userAgent: string;
}

export interface PreparedRegister {
  path: string;
  meta: { name: string; size: number };
  related: { name: string; size: number }[];
  ext: RegisterMediaExt;
  extra?: Record<string, unknown>;
}

export interface IssueStreamUrlParams {
  roomId: string;
  mediaId: string;
  member: MemberRecord;
  track: "video" | "audio";
  upstreamUrl: string;
  kind?: "openlist";
  referer?: string;
  userAgent?: string;
  fileName?: string;
}

export type IssueStreamUrlFn = (params: IssueStreamUrlParams) => string;

export interface GrantMediaContext {
  roomId: string;
  mediaId: string;
  member: MemberRecord;
  biliCredential: BiliCredential | null;
  userAgent: string;
  issueStreamUrl: IssueStreamUrlFn;
}

export interface PreparedGrant {
  variant: string;
  extra?: Record<string, unknown>;
  resolve: (entry: MediaEntry) => Promise<ResolvedMedia>;
}

export interface MediaProvider {
  readonly kind: MediaProviderKind;
  matchesRegister(providerId: string): boolean;
  matchesEntry(entry: MediaEntry): boolean;
  prepareRegister(input: RegisterMediaInput, ctx: RegisterMediaContext): Promise<PreparedRegister>;
  prepareGrant(entry: MediaEntry, ctx: GrantMediaContext): Promise<PreparedGrant>;
}
