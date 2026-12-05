import type { MediaEntry } from "../room-auth.ts";
import {
  ProviderError,
  type GrantMediaContext,
  type MediaProvider,
  type PreparedGrant,
  type PreparedRegister,
  type RegisterMediaContext,
  type RegisterMediaInput,
} from "./types.ts";

/** 从 http(s) URL 的末段路径推断显示名称；空路径或异常时回落为 "直链视频"。 */
export function inferDirectName(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname.split("/").filter(Boolean);
    if (segments.length === 0) return "直链视频";
    const last = segments[segments.length - 1];
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      decoded = last;
    }
    const clean = decoded.trim().slice(0, 128);
    return clean || "直链视频";
  } catch {
    return "直链视频";
  }
}

/** 校验直链地址：仅允许不带凭证的 http / https URL。 */
export function validateDirectUrl(rawUrl: string): string {
  const url = rawUrl.trim();
  if (!url) {
    throw new ProviderError(400, "缺少 url");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProviderError(400, "非法直链地址（仅支持 http/https 且不能包含凭证）");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new ProviderError(400, "非法直链地址（仅支持 http/https 且不能包含凭证）");
  }
  return url;
}

export class DirectMediaProvider implements MediaProvider {
  readonly kind = "direct" as const;

  matchesRegister(providerId: string): boolean {
    return providerId === "direct";
  }

  matchesEntry(entry: MediaEntry): boolean {
    return entry.directUrl !== undefined;
  }

  async prepareRegister(input: RegisterMediaInput, _ctx: RegisterMediaContext): Promise<PreparedRegister> {
    const url = validateDirectUrl(typeof input.url === "string" ? input.url : "");
    const rawName = typeof input.name === "string" ? input.name.trim().slice(0, 128) : "";
    const name = rawName || inferDirectName(url);
    return {
      path: "",
      meta: { name, size: 0 },
      related: [],
      ext: { provider: "直链", directUrl: url },
    };
  }

  async prepareGrant(_entry: MediaEntry, _ctx: GrantMediaContext): Promise<PreparedGrant> {
    return {
      variant: "",
      resolve: async (e) => ({
        url: e.directUrl!,
        name: e.name,
        size: e.size,
      }),
    };
  }
}
