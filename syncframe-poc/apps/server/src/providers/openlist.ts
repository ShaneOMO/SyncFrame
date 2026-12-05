import { OpenListAdapterError, OpenListClient } from "@syncframe/openlist-adapter";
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

export function dirnameOf(p: string): string {
  if (!p || p === "/") return "/";
  const trimmed = p.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i <= 0 ? "/" : trimmed.slice(0, i);
}

/** 重定向地址基本防护：仅 http/https、不允许携带凭证、限制跳数。
 *  注意：不拦截私网地址——用户的 OpenList 可能部署在局域网。 */
export function assertSafeRedirectUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`重定向目标协议不允许: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("重定向目标不允许包含凭证");
  }
}

/** 用 HEAD 手动跟随重定向（最多 5 跳），返回最终地址；HEAD 失败时返回当前地址 */
export async function resolveRedirectChain(url: string): Promise<{ url: string; redirectCount: number }> {
  let current = url;
  for (let i = 0; i < 5; i++) {
    let res: Response;
    try {
      res = await fetch(current, { method: "HEAD", redirect: "manual" });
    } catch {
      return { url: current, redirectCount: i };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { url: current, redirectCount: i };
      current = new URL(loc, current).toString();
      assertSafeRedirectUrl(current);
    } else {
      return { url: current, redirectCount: i };
    }
  }
  return { url: current, redirectCount: 5 };
}

export async function resolveWithClient(
  olClient: OpenListClient,
  baseUrl: string,
  filePath: string,
  userAgent: string,
): Promise<{
  name: string;
  size: number;
  url: string;
  related: { name: string; size: number }[];
}> {
  const detail = await olClient.getFile(filePath, { userAgent: userAgent || "SyncFrame-PoC/0.1" });
  const proxy = `${baseUrl.replace(/\/+$/, "")}/d${filePath.startsWith("/") ? "" : "/"}${filePath}${
    detail.sign ? `?sign=${encodeURIComponent(detail.sign)}` : ""
  }`;
  // 优先 raw_url；服务端跟随重定向链得到最终地址（CORS/签名敏感规避，见 P1）。
  const initial = detail.raw_url ?? proxy;
  const { url: finalUrl } = await resolveRedirectChain(initial);
  return {
    name: detail.name,
    size: detail.size,
    url: finalUrl,
    related: (detail.related ?? []).map((r) => ({ name: r.name, size: r.size })),
  };
}

export interface OpenListMediaProviderOptions {
  accounts: UserAccounts;
  clientFactory?: (baseUrl: string) => OpenListClient;
}

export class OpenListMediaProvider implements MediaProvider {
  readonly kind = "openlist" as const;
  private readonly accounts: UserAccounts;
  private readonly clientFactory: (baseUrl: string) => OpenListClient;
  private readonly clients = new Map<string, { client: OpenListClient; baseUrl: string }>();

  constructor(opts: OpenListMediaProviderOptions) {
    this.accounts = opts.accounts;
    this.clientFactory = opts.clientFactory ?? ((baseUrl) => new OpenListClient({ baseUrl, timeoutMs: 15_000 }));
  }

  invalidateUser(username: string): void {
    const prefix = `${username}:`;
    for (const key of [...this.clients.keys()]) {
      if (key.startsWith(prefix)) this.clients.delete(key);
    }
  }

  private async userClient(username: string, providerId: string): Promise<{ client: OpenListClient; baseUrl: string } | null> {
    const user = this.accounts.getUser(username);
    const cfg = user?.providers.get(providerId);
    if (!cfg || cfg.kind !== "openlist") return null;
    const key = `${username}:${providerId}`;
    let cached = this.clients.get(key);
    if (!cached) {
      cached = { client: this.clientFactory(cfg.baseUrl), baseUrl: cfg.baseUrl };
      await cached.client.login(cfg.username, cfg.password);
      this.clients.set(key, cached);
    }
    return cached;
  }

  /** 调用 OpenList 客户端；若遇到 401 令牌过期则清除缓存并重登录重试一次。 */
  async withUserClient<T>(
    username: string,
    providerId: string,
    fn: (ol: { client: OpenListClient; baseUrl: string }) => Promise<T>,
  ): Promise<T | null> {
    const ol = await this.userClient(username, providerId);
    if (!ol) return null;
    try {
      return await fn(ol);
    } catch (err) {
      const authExpired = err instanceof OpenListAdapterError && (err.apiCode === 401 || err.httpStatus === 401);
      if (!authExpired) throw err;
      this.clients.delete(`${username}:${providerId}`);
      const fresh = await this.userClient(username, providerId);
      if (!fresh) return null;
      return await fn(fresh);
    }
  }

  async browse(
    owner: string,
    providerId: string,
    dirPath: string,
    page: number,
  ): Promise<{
    path: string;
    parent: string;
    page: number;
    totalPages: number;
    content: { name: string; path: string; isDir: boolean; size: number }[];
  }> {
    const perPage = 100;
    let data: Awaited<ReturnType<OpenListClient["listDir"]>> | null;
    try {
      data = await this.withUserClient(owner, providerId, (ol) => ol.client.listDir(dirPath, { page, perPage }));
    } catch (err) {
      throw new ProviderError(502, err instanceof Error ? err.message : String(err));
    }
    if (!data) {
      throw new ProviderError(403, "provider 不存在或不属于房间创建者");
    }
    return {
      path: dirPath,
      parent: dirnameOf(dirPath),
      page,
      totalPages: Math.max(1, Math.ceil((data.total ?? 0) / perPage)),
      content: (data.content ?? []).map((c) => ({
        name: c.name,
        path: c.path ?? (dirPath === "/" ? `/${c.name}` : `${dirPath.replace(/\/+$/, "")}/${c.name}`),
        isDir: Boolean(c.is_dir),
        size: c.size ?? 0,
      })),
    };
  }

  async search(
    owner: string,
    providerId: string,
    keywords: string,
    parent: string,
    page: number,
  ): Promise<{
    keywords: string;
    page: number;
    totalPages: number;
    content: { name: string; parent: string; isDir: boolean; size: number }[];
  }> {
    const perPage = 50;
    let data: Awaited<ReturnType<OpenListClient["search"]>> | null;
    try {
      data = await this.withUserClient(owner, providerId, (ol) => ol.client.search(keywords, { parent, page, perPage }));
    } catch (err) {
      throw new ProviderError(502, err instanceof Error ? err.message : String(err));
    }
    if (!data) {
      throw new ProviderError(403, "provider 不存在或不属于房间创建者");
    }
    return {
      keywords,
      page,
      totalPages: Math.max(1, Math.ceil((data.total ?? 0) / perPage)),
      content: (data.content ?? []).map((c) => ({
        name: c.name,
        parent: c.parent ?? "/",
        isDir: Boolean(c.is_dir),
        size: c.size ?? 0,
      })),
    };
  }

  matchesRegister(providerId: string): boolean {
    return (
      providerId.length > 0
      && providerId !== "direct"
      && providerId !== "auto"
      && providerId !== "bilibili"
      && !providerId.startsWith("bilibili:")
    );
  }

  matchesEntry(entry: MediaEntry): boolean {
    return Boolean(entry.providerOwner && entry.providerId);
  }

  async prepareRegister(input: RegisterMediaInput, ctx: RegisterMediaContext): Promise<PreparedRegister> {
    const filePath = typeof input.path === "string" ? input.path.trim() : "";
    if (!filePath) {
      throw new ProviderError(400, "缺少 path 参数");
    }
    if (!filePath.startsWith("/") || filePath.split("/").includes("..")) {
      throw new ProviderError(400, "非法路径");
    }
    if (!ctx.authUser) {
      throw new ProviderError(401, "需要登录（X-User-Token）");
    }
    if (!ctx.isRoomOwner) {
      throw new ProviderError(403, "只能使用房间创建者本人的 provider");
    }
    const providerCfg = this.accounts.getUser(ctx.authUser)?.providers.get(input.provider);
    if (!providerCfg || providerCfg.kind !== "openlist") {
      throw new ProviderError(403, "provider 不存在或不属于房间创建者");
    }
    let detail: Awaited<ReturnType<typeof resolveWithClient>> | null;
    try {
      detail = await this.withUserClient(ctx.authUser, input.provider, (ol) =>
        resolveWithClient(ol.client, ol.baseUrl, filePath, ctx.userAgent || "SyncFrame-PoC/0.1"),
      );
    } catch (err) {
      throw new ProviderError(502, err instanceof Error ? err.message : String(err));
    }
    if (!detail) {
      throw new ProviderError(403, "provider 不存在或不属于房间创建者");
    }
    return {
      path: filePath,
      meta: { name: detail.name, size: detail.size },
      related: detail.related,
      ext: {
        provider: providerCfg.label,
        providerOwner: ctx.authUser,
        providerId: input.provider,
      },
    };
  }

  async prepareGrant(entry: MediaEntry, ctx: GrantMediaContext): Promise<PreparedGrant> {
    const ua = ctx.userAgent || "SyncFrame-PoC/0.1";
    return {
      variant: "",
      resolve: async (e) => {
        let result: { baseUrl: string; resolved: Awaited<ReturnType<typeof resolveWithClient>> } | null;
        try {
          result = await this.withUserClient(e.providerOwner!, e.providerId!, async (ol) => {
            const resolved = await resolveWithClient(ol.client, ol.baseUrl, e.path, ua);
            return { baseUrl: ol.baseUrl, resolved };
          });
        } catch (err) {
          throw new ProviderError(502, err instanceof Error ? err.message : String(err));
        }
        if (!result) throw new ProviderError(502, "provider 不可用");
        // 跨域修复：网盘存储后端不对浏览器放行 CORS，movi-player 的 fetch/Range 拉流会被拦截。
        // OpenList 走 /stream 票据反代（票据绑定已解析的上游地址，Range/HEAD 透传），
        // 带 OpenList 源站 Referer（部分存储防盗链校验）与播放端 UA（部分存储按 UA 校验）。
        const streamUrl = ctx.issueStreamUrl({
          roomId: ctx.roomId,
          mediaId: ctx.mediaId,
          member: ctx.member,
          track: "video",
          upstreamUrl: result.resolved.url,
          kind: "openlist",
          referer: `${result.baseUrl}/`,
          userAgent: ua,
          fileName: result.resolved.name,
        });
        return { ...result.resolved, url: streamUrl };
      },
    };
  }
}
