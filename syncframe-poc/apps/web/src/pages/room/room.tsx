/**
 * 观影房间页 UI：顶栏徽标 / 邀请行 / 播放器 / 成员统计 / 播放列表 / 各弹窗。
 * 逻辑全部在 useRoom；本文件只渲染。
 */

import { useMemo, useState } from "react";
import { Crown, LogOut, Pencil, Play, Trash2, Users } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { ToastProvider } from "@/components/toaster";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useRoom } from "@/pages/room/useRoom.ts";
import type { MediaListItem, RoomActions } from "@/pages/room/useRoom.ts";
import { formatRoomExpiry } from "@/lib/room-expiry";
import { AddMediaDialog } from "@/pages/room/add-media-dialog.tsx";
import type { MoviElement } from "@/pages/room/engine.ts";

function mediaBadgeVariant(state: string): "secondary" | "default" | "destructive" | "outline" {
  if (state === "ok") return "default";
  if (state === "loading") return "secondary";
  if (state === "fail") return "destructive";
  return "outline";
}

function MediaList({
  items,
  currentId,
  isHost,
  canControl,
  actions,
}: {
  items: MediaListItem[];
  currentId: string;
  /** 房主权限由服务端会话决定。 */
  isHost: boolean;
  /** player 模式下房主可点击播放/添加（clock 模式禁用）。 */
  canControl: boolean;
  actions: RoomActions;
}) {
  const [deleteTarget, setDeleteTarget] = useState<MediaListItem | null>(null);

  return (
    <div className="overflow-hidden rounded-lg border">
      {items.length === 0 ? (
        <div className="py-5 text-center text-sm text-muted-foreground">
          {isHost ? "（播放列表是空的，点右上角「＋ 添加影片」）" : "（等房主添加视频）"}
        </div>
      ) : (
        items.map((item) => {
          const isCurrent = item.mediaId === currentId;
          return (
            <div
              key={item.mediaId}
              className={
                (item.kind === "video" && isHost ? "cursor-pointer " : "cursor-default ") +
                (isCurrent ? "bg-primary/10 " : "") +
                "flex flex-wrap items-center gap-2 border-b px-3 py-2 transition-colors last:border-b-0 hover:bg-muted/50"
              }
              onClick={() => {
                if (item.kind === "video" && canControl) {
                  void actions.hostLoad(item.mediaId, { name: item.name, size: item.size });
                }
              }}
            >
              <Badge variant="outline" className="rounded-full text-[11px] font-normal">
                {item.kind === "subtitle" ? "字幕" : "视频"}
              </Badge>
              {item.provider && (
                <Badge variant="outline" className="rounded-full border-primary/35 text-[11px] font-normal text-primary">
                  {item.provider}
                </Badge>
              )}
              <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
              {item.kind === "subtitle" && (
                <Button size="sm" variant="secondary" className="h-6 px-3 text-xs" onClick={(e) => {
                  e.stopPropagation();
                  void actions.verifySubtitleGrant(item);
                }}>
                  验证授权
                </Button>
              )}
              {item.kind === "video" && canControl && (
                <Button
                  size="sm"
                  variant={isCurrent ? "default" : "secondary"}
                  className="h-6 px-3 text-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.hostLoad(item.mediaId, { name: item.name, size: item.size });
                  }}
                >
                  {isCurrent ? "播放中" : "播放"}
                </Button>
              )}
              {isHost && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  title="从播放列表移除"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDeleteTarget(item);
                  }}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </div>
          );
        })
      )}

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>从播放列表删除「{deleteTarget?.name}」？</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (deleteTarget) void actions.removeMediaItem(deleteTarget);
                setDeleteTarget(null);
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function RoomPage() {
  const room = useRoom();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [deleteRoomOpen, setDeleteRoomOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const mediaItems = room.phase === "ready" ? room.ui.mediaItems : [];
  const existingMediaNames = useMemo(
    () => new Set(mediaItems.filter((item) => item.kind === "video").map((item) => item.name)),
    [mediaItems],
  );

  if (room.phase === "loading") {
    return <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">初始化…</div>;
  }
  if (room.phase === "redirect") return null;

  const { ui, actions } = room;
  const isHost = room.role === "host";
  const expiryHint = ui.roomExpiry ? formatRoomExpiry(ui.roomExpiry) : null;
  const submitRename = (): void => {
    const trimmed = renameName.trim();
    if (!trimmed || renameBusy) return;
    setRenameBusy(true);
    void actions
      .renameRoom(trimmed)
      .then((ok) => ok && setRenameOpen(false))
      .finally(() => setRenameBusy(false));
  };

  return (
    <div className="min-h-screen pb-12">
      <AppHeader>
        {room.invite.available && (
          <Button variant="ghost" size="sm" className="px-2 sm:px-3" onClick={() => setInviteOpen((v) => !v)}>
            <Users className="size-3.5" />
            <span>邀请</span>
          </Button>
        )}
        {isHost && (
          <Button
            variant="destructive"
            size="sm"
            className="px-2 sm:px-3"
            aria-label="删除房间"
            title="删除房间"
            onClick={() => setDeleteRoomOpen(true)}
          >
            <Trash2 className="size-3.5" />
            <span className="hidden sm:inline">删除房间</span>
          </Button>
        )}
        <a href="/lobby.html">
          <Button variant="ghost" size="sm" className="px-2 sm:px-3" aria-label="退出房间" title="退出房间">
            <LogOut className="size-3.5" />
            <span className="hidden sm:inline">退出房间</span>
          </Button>
        </a>
      </AppHeader>

      {/* 房间徽标行（顶栏下方） */}
      <div className="mx-auto mt-4 flex max-w-7xl flex-wrap items-center gap-2 px-4">
        <span className="text-sm font-semibold">{room.roomLabel}</span>
        {isHost && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-muted-foreground"
            title="修改房间名"
            onClick={() => {
              setRenameName(room.roomLabel);
              setRenameOpen(true);
            }}
          >
            <Pencil className="size-3" />
          </Button>
        )}
        {room.mode === "clock" && (
          <Badge variant="outline" className="rounded-full font-mono text-xs">clock</Badge>
        )}
        <Badge variant={isHost ? "default" : "secondary"} className="rounded-full text-xs">
          {room.name} · {isHost ? "房主" : room.session.kind === "user" ? "登录成员" : "游客"}
        </Badge>
        <Badge
          variant="outline"
          className={
            "rounded-full text-xs " + (ui.connOk ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400" : "border-amber-500/40 text-amber-600 dark:text-amber-400")
          }
        >
          {ui.connText}
        </Badge>
        {ui.routeBadge && (
          <Badge
            variant="outline"
            className={
              "rounded-full text-xs " +
              (ui.routeBadge.direct
                ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                : "border-amber-500/40 text-amber-600 dark:text-amber-400")
            }
            title={
              ui.routeBadge.direct
                ? "浏览器直接连接源站拉流，不占用服务器带宽"
                : `经服务端反代，占用服务器带宽${ui.routeBadge.reason ? `（${ui.routeBadge.reason}）` : ""}`
            }
          >
            {ui.routeBadge.direct ? "直连" : "代理"}
          </Badge>
        )}
        <Badge variant={mediaBadgeVariant(ui.mediaBadgeState)} className="max-w-[45ch] truncate rounded-full text-xs">
          {ui.mediaBadgeText}
        </Badge>
        {expiryHint && (
          <Badge
            variant="outline"
            className={
              "max-w-full rounded-full text-xs " +
              (expiryHint.warn ? "border-amber-500/40 text-amber-600 dark:text-amber-400" : "text-muted-foreground")
            }
            title={expiryHint.detail}
          >
            {expiryHint.label}
          </Badge>
        )}
        {/* 成员 chips */}
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {ui.members.map((m) => {
            const canOpenSettings = m.id === room.clientId && room.session.kind === "user";
            return (
              <Badge
                key={m.id}
                variant="outline"
                className={
                  "gap-1 rounded-full text-xs " +
                  (canOpenSettings ? "cursor-pointer border-primary/50" : "")
                }
                title={canOpenSettings ? "账户设置（视频源管理）" : undefined}
                onClick={canOpenSettings ? () => (location.href = "/settings.html") : undefined}
              >
                {m.role === "host" && <Crown className="size-3 text-amber-500" />}
                {m.name}
                {m.role !== "host" && <span className="text-muted-foreground">· {m.kind === "user" ? "成员" : "游客"}</span>}
              </Badge>
            );
          })}
        </span>
      </div>

      {/* 邀请行 */}
      {isHost && room.invite.available && inviteOpen && (
        <div className="mx-auto mt-4 flex max-w-7xl flex-wrap items-center gap-2.5 rounded-xl border bg-card px-4 py-2.5">
          <Label htmlFor="invite-link" className="shrink-0 text-xs text-muted-foreground">
            邀请链接
          </Label>
          <Input id="invite-link" readOnly className="h-8 min-w-[220px] flex-1 text-xs" value={room.invite.link} />
          <Button size="sm" onClick={() => void actions.copyInvite()}>
            复制链接
          </Button>
          <Button
            size="sm"
            variant="destructive"
            title="旧链接立即失效，已加入成员不受影响"
            onClick={() => void actions.rotateInvite()}
          >
            重置链接
          </Button>
        </div>
      )}

      <main className="mx-auto mt-4 grid max-w-7xl grid-cols-1 gap-4 px-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div>
          <Card className="p-2.5">
            {room.mode === "clock" ? (
              <div className="py-8">
                <div className="py-2 text-center font-mono text-5xl font-bold tracking-widest">{ui.clockFace}</div>
                <div className="pb-6 text-center text-sm text-muted-foreground">{ui.clockSub}</div>
              </div>
            ) : (
              <div className="relative aspect-video overflow-hidden rounded-lg bg-black">
                {/* movi-player 是非 React 自定义元素：callback ref 交给引擎管理 */}
                <movi-player
                  ref={(el: unknown) => {
                    if (el) room.playerRef.current = el as MoviElement;
                  }}
                  theme="dark"
                  wasmurl=""
                />
                {ui.gesture && (
                  <div className="absolute inset-0 z-[5] flex items-center justify-center bg-black/70 backdrop-blur-sm">
                    <Button onClick={actions.joinPlay}>
                      <Play className="size-4" />
                      点击加入播放
                    </Button>
                  </div>
                )}
              </div>
            )}
            {!isHost && (
              <div className="flex items-center gap-2 px-1 pt-3 text-xs text-muted-foreground">
                <span
                  className={
                    "inline-block size-1.5 shrink-0 rounded-full " +
                    (ui.viewerPaused ? "bg-amber-500" : "bg-emerald-500")
                  }
                />
                <span>{ui.viewerText}</span>
                <span className="ml-auto font-mono text-xs">{ui.viewerTime}</span>
              </div>
            )}
            <p
              className={
                "min-h-5 break-words px-1 pt-2 text-xs " +
                (ui.statusWarn ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")
              }
              role="status"
            >
              {ui.statusText}
            </p>
          </Card>
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">
                在线成员 <span className="text-xs font-normal text-muted-foreground">按账户身份区分</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex gap-1.5">
                {[
                  { label: "合计", value: ui.statTotal },
                  { label: "房主", value: ui.statHost },
                  { label: "成员", value: ui.statUser },
                  { label: "游客", value: ui.statGuest },
                ].map((s) => (
                  <div
                    key={s.label}
                    className="min-w-[72px] flex-1 rounded-lg border py-2.5 text-center text-xs text-muted-foreground"
                  >
                    {s.label}
                    <b className="mt-0.5 block font-mono text-lg font-semibold text-foreground">{s.value}</b>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                播放列表
                <span className="text-xs font-normal text-muted-foreground">点条目开播（房主）</span>
                {isHost && room.isPlayer && (
                  <Button
                    size="sm"
                    className="ml-auto h-7"
                    onClick={() => {
                      actions.setAddStatus("", false);
                      setAddOpen(true);
                    }}
                  >
                    ＋ 添加影片
                  </Button>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <MediaList
                items={ui.mediaItems}
                currentId={ui.currentMediaId}
                isHost={isHost}
                canControl={isHost && room.isPlayer}
                actions={actions}
              />
            </CardContent>
          </Card>
        </div>
      </main>

      {/* B 站未登录提示（仅登录用户展示；游客由服务端权限错误提示） */}
      <Dialog open={ui.biliHint} onOpenChange={(open) => !open && actions.closeBiliHint()}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>需要登录自己的 B 站账号</DialogTitle>
            <DialogDescription className="break-words">
              B 站功能仅限 SyncFrame 登录用户，不支持匿名播放。完整凭据只存在本浏览器并自动续期，服务器不保存，也不会共享给其他成员。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={actions.closeBiliHint}>
              暂不播放
            </Button>
            <Button onClick={() => (location.href = "/settings.html")}>去登录</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 修改房间名（仅房主） */}
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>修改房间名</DialogTitle>
            <DialogDescription>只是换个显示名，内部房间标识和邀请码不受影响。</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="rename-name">房间名</Label>
              <Input
                id="rename-name"
                maxLength={24}
                autoComplete="off"
                value={renameName}
                onChange={(e) => setRenameName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitRename();
                }}
              />
            </div>
            <Button
              className="w-full"
              disabled={renameBusy || !renameName.trim()}
              onClick={submitRename}
            >
              保存
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 删除房间确认 */}
      <AlertDialog open={deleteRoomOpen} onOpenChange={setDeleteRoomOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除房间「{room.roomLabel}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后当前播放列表和成员会话会清除，房间内所有成员都会被请出。之后仍可使用相同的房间名和邀请码重新创建该房间。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void actions.deleteRoom();
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 添加影片 */}
      {isHost && room.isPlayer && (
        <AddMediaDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          roomId={room.roomId}
          memberToken={room.session.memberToken}
          userToken={room.userToken}
          providers={ui.providers}
          existingMediaNames={existingMediaNames}
          actions={actions}
          msg={ui.addMsg}
          onStatus={actions.setAddStatus}
        />
      )}
    </div>
  );
}

export default function RoomApp() {
  return (
    <ToastProvider>
      <RoomPage />
    </ToastProvider>
  );
}
