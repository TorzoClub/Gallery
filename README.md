# 同装相册 / Torzo Gallery

同装相册是一个面向活动照片征集、展示和投票的相册站点。公开页用于浏览相册、投稿和投票；后台用于管理相册、相片、成员、投票和运行期配置。

`/explore` 新投稿和换图在原图和相片记录都落盘后即受理，不等图片转换。换图受理成功时旧图原图、派生图和微型预览立即删除；新图按 `RECEIVED` → `THUMB_READY` → `READY` 原位显影。投稿机进纸完成并收到受理确认后，播放成功音，停留 3 秒，再滚到页顶显示“大感谢”；本人墙上的结果在彩炮开始（`ThanksImage` 的 `animationstart`）时更新，旧图对其他观众在受理成功时即撤下。相片通过 SSE 上墙；关掉页面也会继续处理。只上传到临时目录还不算投稿。

当前是**单体 SPA + dispatch API**：同一个 Node HTTP Server 监听唯一端口，Hono 在后端最前面处理 API；development 的非 API 请求进入同进程 Vite middleware，production 由 Hono 提供 `dist/client`。旧 `server/`、`web/` 已从当前分支移除，归档在 [`legacy-v3`](https://github.com/TorzoClub/Gallery/tree/legacy-v3) 分支，只作历史参考，不参与当前构建。

## 快速开始

要求 Node.js >= 26.13.0、pnpm >= 12.18.0。

推荐用 Docker 开发，镜像内已经包含 HDR 和 HEIC 所需的 libavif、pillow_heif、exiftool 和 `apple-hdr-heic`：

```bash
cp .env.example .env.development
docker compose -f compose.dev.yaml run --rm api pnpm storage:init
docker compose -f compose.dev.yaml up --build
```

Docker 开发容器会轮询文件修改。macOS 上 bind mount 经常不把宿主机写入变成容器内的 inotify 事件，详见 [docs/configure.md](docs/configure.md)。

宿主机也可以直接跑（没有 libavif 时只能生成 SDR）：

```bash
nvm use
pnpm install
cp .env.example .env.development
pnpm storage:init
pnpm dev
```

默认打开 `http://localhost:7001`。development 和 production 一样，只有一个后端端口：Hono 处理 API，Vite 作为同进程 middleware 提供开发页面。公开页在 `/`，后台在 `/admin`。后台没登录时显示门禁，输入管理员密码后进入；Behind 页右上角的“A”按钮是入口。

首次启动 storage、环境变量和代理配置见 [docs/configure.md](docs/configure.md)。

想看清新投稿或换图的显影过程，可在 `.env.development` 设置 `SUBMISSION_STAGE_DELAY_MS=30000` 并重启开发服务。缩略图、SDR、HDR 每个实际执行的阶段额外等 30 秒，不延迟受理。设为 `0` 或删除该项即可关闭。

已有 v1 storage 时，先备份 storage，再运行 `pnpm update-storage`；v1 不能直接启动。头像文件名在 v2 中使用 member id，不再包含 QQ。旧 v2 相片缺少处理状态时按 `READY` 读取；升级前仍要备份，旧版严格校验会拒绝新增字段，回滚见 [部署说明](docs/deploy.md#9-回滚)。

## 生产运行

```bash
cp .env.example .env.production
# 填写 ADMIN_PASSWORD、JWT_SECRET、STORAGE_PATH、PUBLIC_BASE_URL 等
pnpm start
```

`pnpm start` 会先构建前端到 `dist/client`、服务端到 `dist/server`，然后由 Hono 提供 SPA、API 和图片。默认地址是 `http://localhost:7001`。宿主机直接跑 production 时，PATH 中必须有 libavif 1.4.2 的 `avifenc` / `avifdec` / `avifgainmaputil`，否则 production 启动会失败。推荐直接用 Docker：

Docker（production，镜像内包含 libavif HDR 工具）：

```bash
docker compose up -d --build
```

服务器部署、GHCR 镜像、数据迁移和 nginx 配置见 [docs/deploy.md](docs/deploy.md)。

## 文档

- [docs/introduction.md](docs/introduction.md)：项目结构、技术栈和文档索引
- [docs/configure.md](docs/configure.md)：环境变量、instance 配置、构建、缓存、部署
- [docs/api.md](docs/api.md)：HTTP 接口和 dispatch action
- [docs/auth.md](docs/auth.md)：后台登录、JWT 和权限边界
- [changelogs-2027.md](changelogs-2027.md)：4.4.0 / 4.4.1 版本变更记录
- [changelogs-2026.md](changelogs-2026.md)：4.0.0 / 4.1.0 / 4.1.1 / 4.2.0 / 4.3.0 版本变更记录
- [docs/troubleshooting.md](docs/troubleshooting.md)：常见问题
- [AGENTS.md](AGENTS.md)：协作和 agent 工作边界
- [TODOS.md](TODOS.md)：当前状态和后续待办
