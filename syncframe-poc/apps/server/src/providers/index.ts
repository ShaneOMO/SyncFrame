import { isB23ShortUrl, parseVideoId } from "../bilibili.ts";
import type { GrantResult, MediaEntry, RelatedEntry, RoomRegistry } from "../room-auth.ts";
import type { UserAccounts } from "../user-accounts.ts";
import { BilibiliMediaProvider } from "./bilibili.ts";
import { DirectMediaProvider } from "./direct.ts";
import { OpenListMediaProvider } from "./openlist.ts";
import {
  ProviderError,
  type GrantMediaContext,
  type MediaProvider,
  type RegisterMediaContext,
  type RegisterMediaInput,
} from "./types.ts";

/** 根据用户输入链接或视频号自动判断是 B 站来源还是 HTTP(S) 直链。 */
export function detectProviderFromUrl(rawUrl: string): "bilibili" | "direct" | null {
  const s = rawUrl.trim();
  if (!s) return null;
  if (parseVideoId(s) || isB23ShortUrl(s)) return "bilibili";
  try {
    const u = new URL(s);
    if ((u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password) {
      return "direct";
    }
  } catch {
    return null;
  }
  return null;
}

export interface RegisterMediaSuccess {
  mediaId: string;
  name: string;
  size: number;
  related: RelatedEntry[];
  provider: string;
  duplicate: boolean;
  biliCredential?: unknown;
  [extraKey: string]: unknown;
}

export type GrantMediaSuccess = GrantResult & {
  biliCredential?: unknown;
  [extraKey: string]: unknown;
};

export class MediaProviderRegistry {
  private readonly providers: MediaProvider[];

  constructor(providers: MediaProvider[]) {
    this.providers = providers;
  }

  resolveForRegister(input: RegisterMediaInput): { provider: MediaProvider; input: RegisterMediaInput } {
    let providerKey = (input.provider ?? "").trim();
    if (providerKey === "auto" || (!providerKey && (input.url || input.bvid) && !input.path)) {
      const raw = (typeof input.url === "string" && input.url.trim())
        ? input.url
        : (typeof input.bvid === "string" ? input.bvid : "");
      const detected = detectProviderFromUrl(raw);
      if (!detected) {
        throw new ProviderError(400, "无法识别该链接，请输入 http(s) 视频直链或 B 站链接 / BV 号");
      }
      providerKey = detected;
    }
    if (!providerKey) {
      if (typeof input.path === "string" && input.path.length > 0) {
        throw new ProviderError(400, "缺少 provider（环境变量 OpenList 已移除，请选择账户 provider）");
      }
      throw new ProviderError(400, "缺少 provider 参数");
    }
    const effectiveInput = providerKey === input.provider ? input : { ...input, provider: providerKey };
    const provider = this.providers.find((p) => p.matchesRegister(providerKey));
    if (!provider) {
      throw new ProviderError(400, "不支持的视频来源");
    }
    return { provider, input: effectiveInput };
  }

  resolveForEntry(entry: MediaEntry): MediaProvider | null {
    return this.providers.find((p) => p.matchesEntry(entry)) ?? null;
  }

  async registerMedia(
    roomRegistry: RoomRegistry,
    rawInput: RegisterMediaInput,
    ctx: RegisterMediaContext,
  ): Promise<RegisterMediaSuccess> {
    const { provider, input } = this.resolveForRegister(rawInput);
    const prep = await provider.prepareRegister(input, ctx);
    const result = roomRegistry.registerMedia(ctx.roomId, ctx.member, prep.path, prep.meta, prep.related, prep.ext);
    if ("error" in result) {
      const status = result.error === "只有房主可以添加视频" ? 403 : 400;
      throw new ProviderError(status, result.error, undefined, prep.extra);
    }
    const stored = roomRegistry.resolveMediaPath(ctx.roomId, result.mediaId);
    return {
      mediaId: result.mediaId,
      name: stored?.name ?? prep.meta.name,
      size: stored?.size ?? prep.meta.size,
      related: result.related,
      provider: stored?.provider ?? prep.ext.provider ?? "OpenList",
      duplicate: Boolean(result.duplicate),
      ...(prep.extra ?? {}),
    };
  }

  async grantMedia(
    roomRegistry: RoomRegistry,
    ctx: GrantMediaContext,
  ): Promise<GrantMediaSuccess | null> {
    const entry = roomRegistry.resolveMediaPath(ctx.roomId, ctx.mediaId);
    if (!entry) return null;
    const provider = this.resolveForEntry(entry);
    if (!provider) {
      throw new ProviderError(502, "媒体来源 provider 不可用");
    }
    const prep = await provider.prepareGrant(entry, ctx);
    const grant = await roomRegistry.grant(ctx.roomId, ctx.mediaId, ctx.member, prep.resolve, prep.variant);
    if (!grant) return null;
    return {
      ...grant,
      ...(prep.extra ?? {}),
    };
  }
}

export function createMediaProviders(opts: { accounts: UserAccounts }): {
  registry: MediaProviderRegistry;
  direct: DirectMediaProvider;
  bilibili: BilibiliMediaProvider;
  openlist: OpenListMediaProvider;
} {
  const direct = new DirectMediaProvider();
  const bilibili = new BilibiliMediaProvider({ accounts: opts.accounts });
  const openlist = new OpenListMediaProvider({ accounts: opts.accounts });
  const registry = new MediaProviderRegistry([direct, bilibili, openlist]);
  return { registry, direct, bilibili, openlist };
}

export * from "./types.ts";
export { DirectMediaProvider, inferDirectName, validateDirectUrl } from "./direct.ts";
export { BilibiliMediaProvider } from "./bilibili.ts";
export {
  OpenListMediaProvider,
  dirnameOf,
  assertSafeRedirectUrl,
  resolveRedirectChain,
  resolveWithClient,
} from "./openlist.ts";
