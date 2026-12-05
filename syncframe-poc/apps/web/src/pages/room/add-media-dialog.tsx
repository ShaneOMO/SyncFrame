/**
 * 「添加影片」弹窗（仅房主）：直链 / B 站链接 / OpenList 媒体库 / OpenList 路径。
 */

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BrowsePanel } from "@/pages/room/browse-panel.tsx";
import { loadBiliCredential } from "@/bili-credential.ts";
import { detectInputKind, inferDirectTitleFromUrl, normalizeOpenListPath } from "@/pages/room/media-input.ts";
import type { PublicProvider, RoomActions } from "@/pages/room/useRoom.ts";

type MediaTab = "direct" | "bili" | "openlist" | "path";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roomId: string;
  memberToken: string;
  userToken: string | null;
  providers: PublicProvider[];
  existingMediaNames: ReadonlySet<string>;
  actions: RoomActions;
  msg: { text: string; ok: boolean };
  onStatus: (line: string, warn?: boolean) => void;
}

export function AddMediaDialog({
  open,
  onOpenChange,
  roomId,
  memberToken,
  userToken,
  providers,
  existingMediaNames,
  actions,
  msg,
  onStatus,
}: Props) {
  const [tab, setTab] = useState<MediaTab>("direct");
  const [directName, setDirectName] = useState("");
  const [directUrl, setDirectUrl] = useState("");
  const [biliSource, setBiliSource] = useState("bilibili");
  const [biliUrl, setBiliUrl] = useState("");
  const [pathProvider, setPathProvider] = useState("");
  const [pathValue, setPathValue] = useState("");
  const [browseProvider, setBrowseProvider] = useState("");
  const [busy, setBusy] = useState(false);

  const openlist = useMemo(() => providers.filter((p) => p.kind === "openlist"), [providers]);
  const biliProviders = useMemo(() => providers.filter((p) => p.kind === "bilibili"), [providers]);
  const biliCred = loadBiliCredential();
  const biliBound = biliCred !== null;

  const activeBrowseProvider = useMemo(
    () => (openlist.some((p) => p.id === browseProvider) ? browseProvider : (openlist[0]?.id ?? "")),
    [openlist, browseProvider],
  );
  const activePathProvider = useMemo(
    () => (openlist.some((p) => p.id === pathProvider) ? pathProvider : (openlist[0]?.id ?? "")),
    [openlist, pathProvider],
  );
  const activeBiliSource = useMemo(
    () =>
      biliSource === "bilibili"
      || biliProviders.some((p) => `bilibili:${p.id}` === biliSource)
        ? biliSource
        : "bilibili",
    [biliProviders, biliSource],
  );

  useEffect(() => {
    if (openlist.length === 0 && (tab === "openlist" || tab === "path")) {
      setTab("direct");
    }
  }, [openlist.length, tab]);

  const directHintKind = useMemo(() => detectInputKind(directUrl), [directUrl]);
  const inferredDirectTitle = useMemo(
    () => (!directName.trim() ? inferDirectTitleFromUrl(directUrl) : ""),
    [directName, directUrl],
  );
  const biliHintKind = useMemo(() => detectInputKind(biliUrl), [biliUrl]);

  const submitDirect = async (autoPlay = false): Promise<void> => {
    if (busy || !directUrl.trim()) return;
    setBusy(true);
    try {
      const res = await actions.addMedia(
        { provider: "direct", name: directName.trim(), url: directUrl.trim() },
        { autoPlay, label: directName.trim() || inferDirectTitleFromUrl(directUrl) || undefined },
      );
      if (res.ok) {
        setDirectName("");
        setDirectUrl("");
        if (autoPlay) onOpenChange(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const submitBili = async (autoPlay = false): Promise<void> => {
    if (busy || !biliBound || !biliUrl.trim()) return;
    setBusy(true);
    try {
      const res = await actions.addMedia(
        { provider: activeBiliSource, url: biliUrl.trim() },
        { autoPlay },
      );
      if (res.ok) {
        setBiliUrl("");
        if (autoPlay) onOpenChange(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const submitPath = async (autoPlay = false): Promise<void> => {
    const normalized = normalizeOpenListPath(pathValue);
    if (busy || !activePathProvider || !normalized) return;
    setBusy(true);
    try {
      const res = await actions.addMedia(
        { provider: activePathProvider, path: normalized },
        { autoPlay },
      );
      if (res.ok) {
        setPathValue("");
        if (autoPlay) onOpenChange(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePickBrowse = async (file: { path: string; name: string; size: number }): Promise<void> => {
    if (!activeBrowseProvider) return;
    const res = await actions.addMedia(
      { provider: activeBrowseProvider, path: file.path },
      { autoPlay: true, label: file.name },
    );
    if (res.ok) onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[84vh] overflow-y-auto sm:max-w-[720px]">
        <DialogHeader>
          <DialogTitle>添加影片</DialogTitle>
          <DialogDescription className="sr-only">直链、B 站链接或 OpenList 媒体库</DialogDescription>
        </DialogHeader>
        <Tabs
          value={tab}
          orientation="vertical"
          className="flex flex-col gap-4 sm:flex-row"
          onValueChange={(value) => {
            setTab(value as MediaTab);
            onStatus("", false);
          }}
        >
          <TabsList className="h-auto flex-row justify-start overflow-x-auto sm:w-[132px] sm:flex-col sm:items-stretch sm:justify-start">
            <TabsTrigger value="direct" className="justify-start sm:justify-start">
              直链
            </TabsTrigger>
            <TabsTrigger value="bili" className="justify-start">
              B 站链接
            </TabsTrigger>
            {openlist.length > 0 && (
              <>
                <TabsTrigger value="openlist" className="justify-start">
                  OpenList 媒体库
                </TabsTrigger>
                <TabsTrigger value="path" className="justify-start">
                  OpenList 路径
                </TabsTrigger>
              </>
            )}
          </TabsList>

          <div className="min-w-0 flex-1">
            <TabsContent value="direct">
              <Input
                placeholder="视频名称（可选，留空自动取文件名）"
                maxLength={128}
                value={directName}
                onChange={(e) => setDirectName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitDirect(false);
                }}
              />
              <Input
                className="mt-2"
                placeholder="直链视频地址（http/https）"
                value={directUrl}
                onChange={(e) => setDirectUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitDirect(false);
                }}
              />
              {directHintKind === "bilibili" && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>检测到 B 站链接 / 视频号，</span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs"
                    onClick={() => {
                      setBiliUrl(directUrl.trim());
                      setDirectUrl("");
                      setTab("bili");
                      onStatus("", false);
                    }}
                  >
                    切换到「B 站链接」
                  </Button>
                </div>
              )}
              {directHintKind !== "bilibili" && inferredDirectTitle && (
                <p className="mt-2 break-all text-xs text-muted-foreground">
                  留空将自动命名为：{inferredDirectTitle}
                </p>
              )}
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <Button className="flex-1" disabled={busy || !directUrl.trim()} onClick={() => void submitDirect(false)}>
                  {busy ? "添加中…" : "添加到播放列表"}
                </Button>
                <Button variant="outline" className="flex-1" disabled={busy || !directUrl.trim()} onClick={() => void submitDirect(true)}>
                  添加并播放
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="bili">
              <Select value={activeBiliSource} onValueChange={setBiliSource}>
                <SelectTrigger aria-label="B 站来源">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bilibili">
                    {biliBound
                      ? `本浏览器已登录 B 站${biliCred.uname ? `（${biliCred.uname}）` : "账号"}`
                      : "尚未登录 B 站（登录后自动续期）"}
                  </SelectItem>
                  {!biliBound && (
                    <SelectItem value="__hint" disabled>
                      （扫码绑定后画质更高：账户设置 → 哔哩哔哩）
                    </SelectItem>
                  )}
                  {biliProviders.map((p) => (
                    <SelectItem key={p.id} value={`bilibili:${p.id}`}>
                      {p.label}（用本浏览器 B 站凭证）
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                className="mt-2"
                placeholder="B 站链接、b23.tv 短链或 BV / av / ep / ss 号（支持 ?p= 分 P）"
                value={biliUrl}
                onChange={(e) => setBiliUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitBili(false);
                }}
              />
              {biliHintKind === "direct" && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>检测到普通视频直链，</span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs"
                    onClick={() => {
                      setDirectUrl(biliUrl.trim());
                      setBiliUrl("");
                      setTab("direct");
                      onStatus("", false);
                    }}
                  >
                    切换到「直链」
                  </Button>
                </div>
              )}
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <Button className="flex-1" disabled={busy || !biliBound || !biliUrl.trim()} onClick={() => void submitBili(false)}>
                  {!biliBound ? "请先在账户设置登录 B 站" : busy ? "添加中…" : "添加到播放列表"}
                </Button>
                <Button variant="outline" className="flex-1" disabled={busy || !biliBound || !biliUrl.trim()} onClick={() => void submitBili(true)}>
                  添加并播放
                </Button>
              </div>
            </TabsContent>

            {openlist.length > 0 && (
              <>
                <TabsContent value="openlist">
                  <BrowsePanel
                    roomId={roomId}
                    getToken={() => memberToken}
                    getUserToken={() => userToken}
                    providerId={activeBrowseProvider}
                    onProviderChange={setBrowseProvider}
                    openlistProviders={openlist}
                    existingNames={existingMediaNames}
                    onPick={handlePickBrowse}
                    onStatus={(line, warn) => {
                      onStatus(line, warn);
                    }}
                  />
                </TabsContent>

                <TabsContent value="path">
                  <Select value={activePathProvider} onValueChange={setPathProvider}>
                    <SelectTrigger aria-label="选择 OpenList provider">
                      <SelectValue placeholder="选择 OpenList provider" />
                    </SelectTrigger>
                    <SelectContent>
                      {openlist.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.label}（{p.baseUrl}）
                        </SelectItem>
                      ))}
                      {!userToken && (
                        <SelectItem value="__hint" disabled>
                          （登录后可以配置更多视频源）
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                  <Input
                    className="mt-2"
                    placeholder="OpenList 文件路径，如 /movies/a.mkv"
                    value={pathValue}
                    onChange={(e) => setPathValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void submitPath(false);
                    }}
                  />
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                    <Button className="flex-1" disabled={busy || !pathValue.trim()} onClick={() => void submitPath(false)}>
                      {busy ? "添加中…" : "添加到播放列表"}
                    </Button>
                    <Button variant="outline" className="flex-1" disabled={busy || !pathValue.trim()} onClick={() => void submitPath(true)}>
                      添加并播放
                    </Button>
                  </div>
                </TabsContent>
              </>
            )}

            <p className={`mt-3 min-h-4 break-words text-xs ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`} role="status">
              {msg.text}
            </p>
            <p className="mt-2 text-xs leading-6 break-words text-muted-foreground">
              要添加 OpenList / B 站凭据？
              <button
                type="button"
                className="text-primary underline"
                onClick={() => (location.href = "/settings.html")}
              >
                打开账户设置
              </button>
              （也可以点顶栏自己的昵称）
            </p>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
