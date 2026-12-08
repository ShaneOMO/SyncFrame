export type RoomExpiryReason = "inactive" | "no-media";

export interface RoomExpiryInfo {
  ttlMs: number;
  expiresAt: number;
  expiryReason: RoomExpiryReason;
  active: boolean;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function formatDurationZh(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "不足 1 分钟";
  if (ms >= DAY_MS) return `${Math.ceil(ms / DAY_MS)} 天`;
  if (ms >= HOUR_MS) return `${Math.ceil(ms / HOUR_MS)} 小时`;
  if (ms >= MINUTE_MS) return `${Math.ceil(ms / MINUTE_MS)} 分钟`;
  return "不足 1 分钟";
}

export function formatRoomExpiry(
  expiry: RoomExpiryInfo,
  now = Date.now(),
): { label: string; detail: string; warn: boolean } {
  const ttlText = formatDurationZh(expiry.ttlMs);
  const recreateHint = "过期或删除后，使用相同的房间名和邀请码可重新生成同一个房间和邀请链接（影片列表不保留）。";
  if (expiry.active) {
    return {
      label: `活跃中 · 无人后保留 ${ttlText}`,
      detail: `当前有人在线且已有影片；全员离开且连续 ${ttlText} 无人活动，或清空影片后连续 ${ttlText} 未添加视频时将自动清理。${recreateHint}`,
      warn: false,
    };
  }
  const remaining = Math.max(0, expiry.expiresAt - now);
  const remainText = formatDurationZh(remaining);
  const reasonText = expiry.expiryReason === "no-media" ? "无影片" : "无人";
  const deadlineText = new Date(expiry.expiresAt).toLocaleString();
  const reasonDetail =
    expiry.expiryReason === "no-media"
      ? `当前播放列表没有视频，连续 ${ttlText} 未添加视频将在 ${deadlineText} 自动清理`
      : `当前房间无人活动，连续 ${ttlText} 无人进入将在 ${deadlineText} 自动清理`;
  return {
    label: `${reasonText} · 剩余 ${remainText}`,
    detail: `${reasonDetail}（距到期约 ${remainText}）。${recreateHint}`,
    warn: remaining <= DAY_MS,
  };
}
