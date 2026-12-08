/**
 * 大厅页：
 * - 房间列表：GET /api/rooms，15s 轮询刷新；行右侧「直接加入」预填加入弹窗；
 * - 「创建房间 / 加入房间」弹窗；创建需登录，房间名必填，可设置全实例唯一邀请码；
 * - 右上角账户区：未登录 → 登录按钮；已登录 → 头像下拉菜单（账户设置、管理员另有「用户管理」、退出登录）；
 * - 邀请链接 ?room=<id>&key=<code> 自动加入；成员令牌写入 sessionStorage 后跳房间页。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, LogIn, LogOut, Play, Plus, RefreshCw, Settings, Trash2, Users, Video } from "lucide-react";
import { AppHeader } from "@/components/app-header";
import { ToastProvider, useToast } from "@/components/toaster";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { postJson } from "@/lib/api";
import { clearUser, loadUser, saveUser, userHeaders, type LocalUser } from "@/lib/user";
import { formatDurationZh, formatRoomExpiry, type RoomExpiryReason } from "@/lib/room-expiry";
import { AccountExpiredError, joinRoom as joinRoomMembership, storeJoinResponse, verifyAccount } from "@/lib/room-membership";
import { loadInviteCode, saveInviteCode } from "@/session";

interface RoomSummary {
  roomId: string;
  roomName: string;
  hostName: string;
  createdAt: number;
  lastActiveAt?: number;
  memberCount: number;
  mediaCount: number;
  hasInvite: boolean;
  owned: boolean;
  deletable: boolean;
  roomTtlMs?: number;
  expiresAt?: number;
  expiryReason?: RoomExpiryReason;
  expiryActive?: boolean;
}

const params = new URLSearchParams(location.search);
const linkKey = params.get("key");

function enterRoom(roomId: string): void {
  location.href = `/room.html?room=${encodeURIComponent(roomId)}`;
}

function LobbyPage() {
  const { toast } = useToast();

  // ── 用户 / 登录态 ─────────────────────────────────────
  const [user, setUser] = useState<LocalUser | null>(loadUser);
  const [isAdmin, setIsAdmin] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [authUsername, setAuthUsername] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authErr, setAuthErr] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const authFailureRef = useRef("");

  const refreshAuthState = useCallback(async (current: LocalUser | null) => {
    if (!current) {
      setIsAdmin(false);
      return null;
    }
    try {
      const verified = await verifyAccount();
      setUser(verified);
      setIsAdmin(verified?.role === "admin");
      authFailureRef.current = "";
      return verified;
    } catch (err) {
      clearUser();
      setUser(null);
      setIsAdmin(false);
      authFailureRef.current = err instanceof Error ? err.message : String(err);
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshAuthState(user).finally(() => setAuthReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submitLogin = async () => {
    setAuthErr("");
    setAuthBusy(true);
    try {
      const data = await postJson("/api/auth/login", { username: authUsername, password: authPassword });
      const next: LocalUser = {
        token: String(data.userToken),
        username: String(data.username ?? authUsername).trim(),
      };
      saveUser(next);
      setUser(next);
      setAuthPassword("");
      setAuthOpen(false);
      await refreshAuthState(next);
      toast(`已登录 ${next.username}，点右上角头像管理视频源（OpenList / B 站）`);
    } catch (err) {
      setAuthErr(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  };

  // ── 房间列表 ──────────────────────────────────────────
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  const [roomTtlMs, setRoomTtlMs] = useState(7 * 24 * 60 * 60 * 1000);
  const [roomsError, setRoomsError] = useState(false);
  const userRef = useRef(user);
  userRef.current = user;

  const refreshRoomList = useCallback(async () => {
    try {
      const res = await fetch("/api/rooms", { headers: userHeaders(userRef.current) });
      const body = (await res.json().catch(() => ({}))) as { rooms?: RoomSummary[]; roomTtlMs?: number };
      setRooms(body.rooms ?? []);
      if (typeof body.roomTtlMs === "number" && body.roomTtlMs > 0) setRoomTtlMs(body.roomTtlMs);
      setRoomsError(false);
    } catch {
      setRooms([]);
      setRoomsError(true);
    }
  }, []);

  useEffect(() => {
    void refreshRoomList();
    const timer = window.setInterval(() => void refreshRoomList(), 15_000);
    return () => window.clearInterval(timer);
  }, [refreshRoomList, user]);

  const [deleteTarget, setDeleteTarget] = useState<RoomSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const deleteRoom = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(deleteTarget.roomId)}`, {
        method: "DELETE",
        headers: userHeaders(userRef.current),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast(`删除失败：${body.error ?? `HTTP ${res.status}`}`);
        return;
      }
      toast(`房间「${deleteTarget.roomName}」已移除`);
      await refreshRoomList();
    } catch (err) {
      toast(`删除失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setDeleteBusy(false);
      setDeleteTarget(null);
    }
  };

  // ── 创建房间弹窗 ──────────────────────────────────────
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createHasInvite, setCreateHasInvite] = useState(true);
  const [createInvite, setCreateInvite] = useState("");
  const [createErr, setCreateErr] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const openCreate = () => {
    setCreateErr("");
    if (!user) {
      setAuthOpen(true);
      return;
    }
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    setCreateErr("");
    if (!user) {
      setCreateOpen(false);
      setAuthOpen(true);
      return;
    }
    const name = createName.trim();
    if (!name) {
      setCreateErr("请填写房间名");
      return;
    }
    setCreateBusy(true);
    try {
      const data = await postJson(
        "/api/rooms",
        { name, inviteCode: createHasInvite ? createInvite.trim() : "", noInvite: !createHasInvite },
        user.token,
      );
      const newRoomId = String(data.roomId);
      const inviteCode = typeof data.inviteCode === "string" ? data.inviteCode : "";
      storeJoinResponse(newRoomId, data, inviteCode);
      saveInviteCode(newRoomId, inviteCode);
      enterRoom(newRoomId);
    } catch (err) {
      setCreateErr(`创建失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setCreateBusy(false);
    }
  };

  // ── 加入房间弹窗 ──────────────────────────────────────
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinRoomId, setJoinRoomId] = useState(params.get("room") ?? "");
  const [joinCode, setJoinCode] = useState("");
  const [joinName, setJoinName] = useState("");
  const [joinErr, setJoinErr] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const joinBtnRef = useRef<HTMLButtonElement>(null);

  const openJoin = (room?: RoomSummary) => {
    setJoinErr("");
    setJoinCode("");
    setJoinRoomId(room?.roomId ?? "");
    if (room && (room.owned || !room.hasInvite)) {
      setJoinOpen(false);
      void doJoin(room.roomId, "", "");
      return;
    }
    setJoinOpen(true);
  };

  const doJoin = async (roomIdRaw: string, codeRaw: string, nameRaw: string) => {
    setJoinErr("");
    const roomId = roomIdRaw.trim().toLowerCase();
    const code = codeRaw.trim().toUpperCase();
    if (!roomId && !code) {
      setJoinErr("请输入邀请码");
      setJoinOpen(true);
      return;
    }
    setJoinBusy(true);
    try {
      const session = await joinRoomMembership({
        ...(roomId ? { roomId } : {}),
        account: userRef.current,
        inviteCode: code,
        guestName: nameRaw,
      });
      enterRoom(session.roomId);
    } catch (err) {
      if (err instanceof AccountExpiredError) {
        clearUser();
        setUser(null);
        setIsAdmin(false);
      }
      setJoinErr(`加入失败：${err instanceof Error ? err.message : String(err)}`);
      setJoinOpen(true);
    } finally {
      setJoinBusy(false);
    }
  };

  const submitJoin = () => void doJoin(joinRoomId, joinCode, joinName);
  const ttlLabel = formatDurationZh(roomTtlMs);

  useEffect(() => {
    if (!authReady) return;
    const linkRoom = params.get("room");
    if (!linkRoom) return;
    const code = linkKey ?? loadInviteCode(linkRoom);
    const linkName = params.get("name") ?? "";
    setJoinRoomId(linkRoom);
    setJoinCode(code);
    setJoinName(linkName);
    if (authFailureRef.current) {
      setJoinErr(authFailureRef.current);
      setJoinOpen(true);
      return;
    }
    const timer = window.setTimeout(() => void doJoin(linkRoom, code, linkName), 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authReady]);

  return (
    <div className="min-h-screen">
      <AppHeader>
        {user ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="gap-2 rounded-full pl-1 pr-2.5">
                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                  {user.username.slice(0, 1).toUpperCase()}
                </span>
                <span className="max-w-[8rem] truncate">{user.username}</span>
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onSelect={() => (location.href = "/settings.html")}>
                <Settings className="size-4" />
                账户设置
              </DropdownMenuItem>
              {isAdmin && (
                <DropdownMenuItem onSelect={() => (location.href = "/settings.html#users")}>
                  <Users className="size-4" />
                  用户管理
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={() => {
                  clearUser();
                  location.href = "/lobby.html";
                }}
              >
                <LogOut className="size-4" />
                退出登录
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setAuthOpen(true)}>
            <LogIn className="size-3.5" />
            登录
          </Button>
        )}
      </AppHeader>

      <main className="mx-auto w-full max-w-2xl px-4 pb-24 pt-16 sm:pt-24">
        {/* 首屏：一个核心信息 + 主行动 */}
        <div className="mb-14 text-center sm:mb-16">
          <Badge variant="outline" className="mb-4 rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-widest">
            SyncFrame
          </Badge>
          <h1 className="mb-3 text-3xl font-bold tracking-tight sm:text-4xl">和朋友，同步看每一帧</h1>
          <p className="mx-auto max-w-[40ch] text-sm leading-7 text-muted-foreground">
            开一个房间，把链接丢给朋友。点开就进房，播放、暂停、进度全程同步。
          </p>
          {params.get("expired") && (
            <p className="mt-4 text-sm text-amber-600 dark:text-amber-400">房间会话已过期，请重新加入</p>
          )}
          {params.get("auth") === "required" && (
            <p className="mt-4 text-sm text-amber-600 dark:text-amber-400">登录状态需要重新验证，请登录后再加入；也可以以游客身份继续</p>
          )}
        </div>

        <div className="mb-10 flex justify-center gap-3">
          <Button onClick={openCreate}>
            <Plus className="size-4" />
            创建房间
          </Button>
          <Button variant="outline" onClick={() => openJoin()}>
            <LogIn className="size-4" />
            加入房间
          </Button>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Video className="size-4 text-muted-foreground" />
              进行中的房间
              <span className="ml-auto text-xs font-normal text-muted-foreground">
                {rooms !== null && rooms.length > 0 ? `${rooms.length} 个房间` : ""}
              </span>
            </CardTitle>
            <CardDescription>
              公开房间可直接进入；设有邀请码的房间需要输入邀请码。房主进入自己的房间无需填写。房间连续 {ttlLabel} 无人活动或无影片列表时会自动清理，清理后用相同房间名和邀请码可重建同房间。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="overflow-hidden rounded-lg border">
              {rooms === null ? (
                <div className="py-5 text-center text-sm text-muted-foreground">加载中…</div>
              ) : roomsError ? (
                <div className="py-5 text-center text-sm text-muted-foreground">房间列表加载失败，请稍后重试</div>
              ) : rooms.length === 0 ? (
                <div className="py-5 text-center text-sm text-muted-foreground">
                  还没有房间，来开第一个吧。房间连续 {ttlLabel} 无人活动或无影片列表会自动清理；清理后用相同房间名和邀请码可重建。
                </div>
              ) : (
                rooms.map((r) => {
                  const expiry =
                    r.expiresAt !== undefined
                      ? formatRoomExpiry({
                          ttlMs: r.roomTtlMs ?? roomTtlMs,
                          expiresAt: r.expiresAt,
                          expiryReason: r.expiryReason ?? "inactive",
                          active: Boolean(r.expiryActive),
                        })
                      : null;
                  return (
                    <div
                      key={r.roomId}
                      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3.5 transition-colors last:border-b-0 hover:bg-muted/50"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {r.roomName}
                        <span className="ml-1 font-normal text-muted-foreground">· {r.hostName}</span>
                      </span>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span className="whitespace-nowrap">
                          {r.memberCount} 人在线 · {r.mediaCount} 个视频
                        </span>
                        {expiry && (
                          <Badge
                            variant="outline"
                            className={
                              "rounded-full text-[11px] font-normal " +
                              (expiry.warn ? "border-amber-500/40 text-amber-600 dark:text-amber-400" : "text-muted-foreground")
                            }
                            title={expiry.detail}
                          >
                            {expiry.label}
                          </Badge>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <Button size="sm" onClick={() => openJoin(r)}>
                          <Play className="size-3.5" />
                          立即加入
                        </Button>
                        {r.deletable && (
                          <Button size="sm" variant="destructive" onClick={() => setDeleteTarget(r)}>
                            <Trash2 className="size-3.5" />
                            删除
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <Button variant="outline" size="sm" className="mt-3" onClick={() => void refreshRoomList()}>
              <RefreshCw className="size-3" />
              刷新
            </Button>
          </CardContent>
        </Card>

        <p className="mt-10 break-words border-t pt-6 text-center text-xs leading-7 text-muted-foreground">
          进房后，房主点「添加影片」加入直链、B 站或 OpenList 片源，播放、暂停、进度、倍速全员同步。
          <br />
          房间会话保存在浏览器中，过期后回到本页重新加入即可。
        </p>
      </main>

      {/* 登录弹窗 */}
      <Dialog open={authOpen} onOpenChange={setAuthOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">登录</DialogTitle>
            <DialogDescription>
              没有账户？联系管理员开通。游客无需账户，点邀请链接就能进房观看。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="auth-username">用户名</Label>
              <Input
                id="auth-username"
                maxLength={24}
                autoComplete="username"
                value={authUsername}
                onChange={(e) => setAuthUsername(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    if (authPassword) void submitLogin();
                    else document.getElementById("auth-password")?.focus();
                  }
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="auth-password">密码</Label>
              <Input
                id="auth-password"
                type="password"
                maxLength={64}
                autoComplete="current-password"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitLogin();
                }}
              />
            </div>
            <Button className="w-full" disabled={authBusy} onClick={() => void submitLogin()}>
              登录
            </Button>
            {authErr && (
              <p className="min-h-4 text-xs text-amber-600 dark:text-amber-400" role="status">
                {authErr}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* 创建房间弹窗 */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              创建房间
              <Badge variant="outline" className="ml-auto rounded-full border-amber-500/30 text-amber-600 dark:text-amber-400">
                需登录
              </Badge>
            </DialogTitle>
            <DialogDescription>
              当房主：添加直链、B 站或 OpenList 影片，播放节奏由你掌控。房间连续 {ttlLabel} 无人活动或无影片列表会自动清理；使用相同的房间名和邀请码可重新生成同一个房间和邀请链接。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="create-name">房间名（必填，会显示在房间列表）</Label>
              <Input
                id="create-name"
                maxLength={24}
                placeholder="例如：周末电影夜"
                autoComplete="off"
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !createBusy) void submitCreate();
                }}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm select-none">
              <Checkbox checked={createHasInvite} onCheckedChange={(v) => setCreateHasInvite(v === true)} />
              设置邀请码 <span className="text-muted-foreground">（关闭后任何人都可以直接进入）</span>
            </label>
            {createHasInvite && (
              <div className="space-y-2">
                <Label htmlFor="create-invite">
                  访问码（邀请码） <span className="font-normal text-muted-foreground">（可选，4-16 位字母/数字）</span>
                </Label>
                <Input
                  id="create-invite"
                  maxLength={16}
                  placeholder="留空则自动生成"
                  autoComplete="off"
                  value={createInvite}
                  onChange={(e) => setCreateInvite(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !createBusy) void submitCreate();
                  }}
                />
              </div>
            )}
            <Button className="w-full" disabled={createBusy} onClick={() => void submitCreate()}>
              创建房间
            </Button>
            {createErr && (
              <p className="min-h-4 text-xs text-amber-600 dark:text-amber-400" role="status">
                {createErr}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* 加入房间弹窗 */}
      <Dialog open={joinOpen} onOpenChange={setJoinOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>加入房间</DialogTitle>
            <DialogDescription>输入房主提供的邀请码即可加入；也可以从房间列表直接进入公开房间。</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="join-code">邀请码</Label>
              <Input
                id="join-code"
                maxLength={16}
                placeholder="邀请码"
                autoComplete="off"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") joinBtnRef.current?.click();
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="join-name">{user ? "登录身份" : "游客昵称（可选）"}</Label>
              <Input
                id="join-name"
                maxLength={24}
                disabled={Boolean(user)}
                placeholder={user ? user.username : "留空则由服务端生成游客昵称"}
                autoComplete="nickname"
                value={user ? user.username : joinName}
                onChange={(e) => setJoinName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") joinBtnRef.current?.click();
                }}
              />
            </div>
            <Button ref={joinBtnRef} className="w-full" disabled={joinBusy} onClick={() => void submitJoin()}>
              加入房间
            </Button>
            {joinErr && (
              <p className="min-h-4 text-xs text-amber-600 dark:text-amber-400" role="status">
                {joinErr}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* 删除房间确认 */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除房间「{deleteTarget?.roomName}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后当前播放列表和成员会话会清除，房间内所有成员都会被请出。之后仍可使用相同的房间名和邀请码重新创建该房间。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteBusy}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={deleteBusy} onClick={(e) => {
              e.preventDefault();
              void deleteRoom();
            }}>
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default function LobbyApp() {
  return (
    <ToastProvider>
      <LobbyPage />
    </ToastProvider>
  );
}
