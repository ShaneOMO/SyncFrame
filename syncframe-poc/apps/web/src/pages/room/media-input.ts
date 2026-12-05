/**
 * 添加影片输入辅助函数（纯函数，可在前后端测试中复用）：
 * - 输入类型自动识别（B 站 / HTTP(S) 直链 / OpenList 路径）
 * - 直链标题从 URL 文件名自动推断
 * - OpenList 路径自动规范化（补全前导 `/`）
 */

export type DetectedMediaInputKind = "bilibili" | "direct" | "openlist-path";

/** 判断用户输入内容最可能是哪一类视频来源；无法确定返回 null。 */
export function detectInputKind(raw: string): DetectedMediaInputKind | null {
  const s = raw.trim();
  if (!s) return null;
  if (/BV1[a-zA-Z0-9]{9}/.test(s)) return "bilibili";
  if (/^(?:av|ep|ss)\d{2,}$/i.test(s)) return "bilibili";
  if (/b23\.tv\/[^\s/?#]+/i.test(s)) return "bilibili";
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") {
      const host = u.hostname.toLowerCase();
      if (host === "b23.tv" || host === "bilibili.com" || host.endsWith(".bilibili.com")) {
        return "bilibili";
      }
      return "direct";
    }
  } catch {
    // 非标准 URL，继续检查是否为绝对文件路径
  }
  if (s.startsWith("/")) return "openlist-path";
  return null;
}

/** 从 http(s) 直链 URL 提取可读文件名作为默认视频名称；提取不到返回空串。 */
export function inferDirectTitleFromUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const segments = u.pathname.split("/").filter(Boolean);
    if (segments.length === 0) return "";
    const last = segments[segments.length - 1];
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      decoded = last;
    }
    return decoded.trim().slice(0, 128);
  } catch {
    return "";
  }
}

/** 规范化用户输入的 OpenList 路径（去掉首尾空格；若忘了写前导 `/` 且不是 URL 则自动补 `/`）。 */
export function normalizeOpenListPath(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("/") || s.includes("://")) return s;
  return `/${s}`;
}
