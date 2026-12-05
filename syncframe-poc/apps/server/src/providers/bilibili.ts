import {
  BilibiliClient,
  biliCredentialCookie,
  credentialFingerprint,
  getPlayUrlCached,
  isB23ShortUrl,
  parseVideoId,
  parseVideoPage,
  requireDirectBilibiliPlay,
  resolveB23ShortUrl,
  type BiliCredential,
} from "../bilibili.ts";
import { prepareBiliCredential } from "../bilibili-refresh.ts";
import type { MediaEntry } from "../room-auth.ts";
import type { UserAccounts } from "../user-accounts.ts";
import {
  ProviderError,
  type GrantMediaContext,
  type MediaProvider,
  type PreparedGrant,
  type PreparedRegister,
  type RegisterMediaContext,
  type RegisterMediaInput,
} from "./types.ts";

export interface BilibiliMediaProviderOptions {
  accounts?: UserAccounts;
  prepareCredential?: typeof prepareBiliCredential;
  createClient?: (credential: BiliCredential) => BilibiliClient;
}

export class BilibiliMediaProvider implements MediaProvider {
  readonly kind = "bilibili" as const;
  private readonly accounts?: UserAccounts;
  private readonly prepareCredential: typeof prepareBiliCredential;
  private readonly createClient: (credential: BiliCredential) => BilibiliClient;

  constructor(opts: BilibiliMediaProviderOptions = {}) {
    this.accounts = opts.accounts;
    this.prepareCredential = opts.prepareCredential ?? prepareBiliCredential;
    this.createClient =
      opts.createClient
      ?? ((credential) => new BilibiliClient({ cookie: biliCredentialCookie(credential), buvid3: credential.buvid3 }));
  }

  matchesRegister(providerId: string): boolean {
    return providerId === "bilibili" || providerId.startsWith("bilibili:");
  }

  matchesEntry(entry: MediaEntry): boolean {
    return Boolean(entry.bilibili);
  }

  private resolveLabel(providerId: string, authUser: string | null): string {
    if (providerId.startsWith("bilibili:") && authUser && this.accounts) {
      const id = providerId.slice("bilibili:".length);
      const cfg = this.accounts.getUser(authUser)?.providers.get(id);
      if (cfg && cfg.kind === "bilibili" && cfg.label) return cfg.label;
    }
    return "哔哩哔哩";
  }

  async prepareRegister(input: RegisterMediaInput, ctx: RegisterMediaContext): Promise<PreparedRegister> {
    if (!ctx.biliCredential) {
      throw new ProviderError(401, "请先在本浏览器登录自己的 B 站账号", "BILI_AUTH_REQUIRED");
    }
    const rawUrl = (typeof input.url === "string" && input.url.trim())
      ? input.url.trim()
      : (typeof input.bvid === "string" ? input.bvid.trim() : "");
    let effectiveUrl = rawUrl;
    let ref = parseVideoId(effectiveUrl);
    if (!ref && isB23ShortUrl(rawUrl)) {
      const resolved = await resolveB23ShortUrl(rawUrl);
      if (resolved) {
        effectiveUrl = resolved;
        ref = parseVideoId(resolved);
      }
    }
    if (!ref) {
      throw new ProviderError(
        400,
        "无法识别 bilibili 视频（支持 BV 号 / av 号 / 视频或番剧链接 / ep、ss 号 / b23.tv 短链）",
      );
    }
    const page = parseVideoPage(effectiveUrl);

    let extra: Record<string, unknown> | undefined;
    try {
      const prepared = await this.prepareCredential(ctx.biliCredential);
      if (prepared.changed) extra = { biliCredential: prepared.credential };
      const bc = this.createClient(prepared.credential);
      const info = ref.epId || ref.seasonId
        ? await bc.getBangumiInfo({ epId: ref.epId, seasonId: ref.seasonId })
        : await bc.getVideoInfo(ref, page);
      const label = this.resolveLabel(input.provider, ctx.authUser);
      return {
        path: "",
        meta: { name: info.title, size: 0 },
        related: [],
        ext: {
          provider: label,
          bilibili: { bvid: info.bvid, cid: info.cid, aid: info.aid, epId: info.epId },
        },
        ...(extra ? { extra } : {}),
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(502, err instanceof Error ? err.message : String(err), undefined, extra);
    }
  }

  async prepareGrant(_entry: MediaEntry, ctx: GrantMediaContext): Promise<PreparedGrant> {
    if (ctx.member.kind !== "user") {
      throw new ProviderError(403, "B 站视频仅限 SyncFrame 登录用户观看", "BILI_USER_REQUIRED");
    }
    if (!ctx.biliCredential) {
      throw new ProviderError(401, "请先在本浏览器登录自己的 B 站账号", "BILI_AUTH_REQUIRED");
    }
    let prepared: Awaited<ReturnType<typeof prepareBiliCredential>>;
    try {
      prepared = await this.prepareCredential(ctx.biliCredential);
    } catch (err) {
      throw new ProviderError(502, err instanceof Error ? err.message : String(err));
    }
    const extra = prepared.changed ? { biliCredential: prepared.credential } : undefined;
    const fingerprint = credentialFingerprint(biliCredentialCookie(prepared.credential, true));
    const bc = this.createClient(prepared.credential);

    return {
      variant: fingerprint,
      ...(extra ? { extra } : {}),
      resolve: async (e) => {
        try {
          const play = await getPlayUrlCached(
            bc,
            { bvid: e.bilibili!.bvid, cid: e.bilibili!.cid, epId: e.bilibili!.epId },
            fingerprint,
          );
          const direct = requireDirectBilibiliPlay(play);
          return {
            url: direct.url,
            audioUrl: direct.audioUrl,
            direct: true,
            name: e.name,
            size: 0,
          };
        } catch (err) {
          throw new ProviderError(502, err instanceof Error ? err.message : String(err), undefined, extra);
        }
      },
    };
  }
}
