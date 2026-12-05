# SyncFrame 代码目录

多人同步观影室全部代码（pnpm workspaces：apps + packages + tests）。
运行、部署与完整说明见仓库根目录的 [README](../README.md)。

## 结构

```text
apps/web/                  # Vite + React 前端（lobby.html / room.html / settings.html / public/ 静态脚本）
apps/server/               # Node 后端（REST 鉴权 + WS 同步房间 + 模块化 src/providers/ 媒体源 + SQLite WAL store.ts）
packages/sync-protocol/    # 同步协议包（时钟偏移、跟随纠偏、消息校验、SyncClient）
packages/openlist-adapter/ # OpenList API 适配器
tests/
├── sync/                  # p2 协议单测（protocol-unit） / 仿真 / 浏览器同步与冒烟
├── p3/                    # 安全测试 / 无头 E2E / 大厅 UI 冒烟 / 移动端布局检查
└── p4/                    # B 站、视频 provider 抽象（media-providers.test.ts）、OpenList 与持久化单元测试
```

## 媒体来源与持久化

- **直链**：免配置，留空名称可自动从链接推断文件名；支持添加到列表或直接开播。
- **B 站链接**：仅限 SyncFrame 登录用户；支持 BV / av / ep / ss、分 P（`?p=`）与 `b23.tv` 短链；完整可续期凭据只保存在用户当前浏览器的 `localStorage`，服务端仅按请求进行扫码、续期与播放地址解析，不保存凭据也不代理视频字节，播放时由浏览器直连 B 站 CDN。
- **OpenList 媒体库 / 路径**：房主本人在账户设置保存 OpenList 凭据到服务端，同文件按 provider 隔离去重；播放时由服务端 `/stream` 透传 Range / HEAD 代理，绕过网盘存储 CORS 限制。
- **数据持久化与账户**：通过 Node 内置 `node:sqlite`（WAL 模式）持久化至 `DATA_DIR/syncframe.db`。注册已关闭，管理员由 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 环境变量初始化并管理其余账户。

## 常用命令

```bash
pnpm run typecheck     # 全仓含前后端与测试类型检查
pnpm run build         # 前端生产构建（输出至 apps/web/dist）
pnpm run test          # 类型检查 + 全部单测 + 安全测试 + 无头 E2E
pnpm run test:unit     # 协议、B 站、OpenList 与持久化单元测试
pnpm run p2:sim        # 同步协议仿真（可设 SYNC_SIM_RTT=100 模拟 WAN）
pnpm run test:browser  # p3:ui + p4:mobile + p2:browser（需本机 Chrome / Chromium / Edge）
```
