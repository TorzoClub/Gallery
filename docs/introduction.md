# 项目概览

同装相册（Torzo Gallery）是一个面向活动照片征集、展示和投票的相册站点。公开页用于浏览相册、投稿和投票；后台用于管理相册、相片、成员、投票和运行期配置。

## 当前范围

- 根目录是单体 SPA + dispatch API：一个 Hono HTTP 服务同时提供前端、API、图片和健康检查。
- 前端在 `src/web/`，后端在 `src/server/`，共享 wire 类型在 `src/shared/`。
- 图片 source 支持 jpg/png/gif/webp/avif/heic；HEIC 由 Docker 内的 `pillow_heif` 解出 SDR，HDR HEIC 由 `apple-hdr-heic-decoder` 处理。
- `src/web/components/deprecated/` 放已弃用但值得留着的组件：不被任何页面引用，只是造型或交互还有参考价值、以后可能复用。规则见 [designs.md](designs.md) 的“已弃用组件”。
- 测试在 `test/`，当前覆盖服务端业务逻辑、storage、图片、登录、静态服务和缓存。
- storage schema 当前为 v2；v1 需要先运行 `pnpm update-storage`。
- 旧 `server/`、`web/`、脚本和 CI 已从当前分支移除，归档在 [`legacy-v3`](https://github.com/TorzoClub/Gallery/tree/legacy-v3) 分支，不参与当前分支的构建、测试、lint、部署。
- 后台页面和样式按路由异步加载，公开页首屏不会加载后台代码。
- 后台是 `/admin`；使用完整 AdminPool 查询，并在 AdminConsole 中管理运行期配置和名单簿成员。
- 公开页和 Admin 分别通过 `/events/pool`、`/admin/events/pool` 接收 SSE 增量更新。

更细的状态和待办见 [TODOS.md](../TODOS.md)。

## 项目结构

```text
.
├── src/
│   ├── web/                 React SPA：公开页 + 后台
│   ├── server/              Hono dispatch API、storage、图片、CLI
│   └── shared/              DTO、instance config 类型
├── test/                    服务端测试
├── public/                  favicon、bg、manifest
├── index.html               Vite SPA 入口
├── docs/                    项目文档
├── dist/
│   ├── client/              Vite 产物（hash assets）
│   └── server/              tsup 产物
├── README.md
├── TODOS.md
└── AGENTS.md
```

前端内部大致分为：

- 公开页组件、布局、hooks 和资源；
- `admin/` 后台页面、组件和样式；
- `api/` 同源 dispatch 客户端。

后端内部：

- `api/`：Hono 路由、登录、上传和静态服务；
- `instance/`：instance 生命周期、action registry、序列化、图片准备；
- `core/`：Immutable 领域模型；
- `storage/`：JSON/图片持久化、lock、codec；
- `config/`：env 和 instance 配置。

## 请求流

development 和 production 都由同一个 Node HTTP Server 监听唯一端口。Hono 始终在后端最前面；development 的 Vite 只是同进程 middleware，不单独监听端口。

```text
浏览器
  │  HTTP / WebSocket：唯一端口 HTTP_PORT
  ▼
Node HTTP Server
  │
  ├── API 路径（isApiLikePath）
  │     ├── POST /query/*, /mutate/*
  │     ├── POST /admin/query/*, /admin/mutate/*
  │     ├── POST /auth/login, /upload-image
  │     ├── GET /images/source|optimized|thumb/*
  │     ├── GET /events/pool, /admin/events/pool（SSE）
  │     └── GET /healthz
  │           ▼
  │        Hono API listener
  │           ├── dispatch action
  │           ├── instance / core / storage
  │           └── sharp 图片流程
  │
  ├── development：其他请求
  │     ▼
  │   Vite middleware（同进程，不单独监听）
  │     ├── index.html / SPA 路由
  │     ├── /src/*、/@vite/client
  │     ├── public 静态资源
  │     └── HMR WebSocket（同一端口）
  │
  └── production：其他请求
        ▼
      Hono static
        ├── dist/client 真实文件
        ├── SPA fallback 到 index.html
        └── hash assets / 图片强缓存
```

- API 路径不会进入 Vite。
- development 的 HMR WebSocket 也使用同一个端口，没有独立的 Vite 端口。
- production 不加载 Vite，所有非 API 请求由 Hono 静态服务和 SPA fallback 处理。

### mutation 生命周期

后台和公开页的写操作走两阶段 mutation：

1. `prepare`：准备原图或同步流程需要的派生图，不进入持久化串行区；需要新 photo id 时调用内部 mutation `allocateId`。
2. `commit`：同步完成纯 JS pool 变更，不允许在 commit 中 `await`。
3. persistence：pool/config 的写入统一进入串行队列，按 commit 顺序落盘。

`/explore` 新投稿用 `acceptSubmission`，换图用 `acceptSubmissionEdit`，原图和 Photo 落盘就返回，派生图分阶段生成，状态通过 SSE 推送；换图受理成功时旧图和派生文件立即清理。只改介绍仍用同步 `updateSubmission`；旧 `submitPhoto` 同步等待图片处理。转换子进程只写临时产物，主进程负责正式文件和 JSON。

内部 mutation 不属于 HTTP action 表，不会通过 `/mutate` 或 `/admin/mutate` 暴露。任何 pool 变化，包括 `next_id`，都必须立即进入持久化队列；不允许把状态变更留到下一次 mutation。

## 技术栈

- React 19
- Vite 8
- TypeScript 7
- React Router
- Hono + `@hono/node-server`
- Zod
- Immutable.js
- Vitest
- sharp
- pnpm

后台没有引入第三方 UI 框架；表格、弹窗、提示、上传和搜索选择器都在项目内实现。

## 关键决策

- 单体同源：前端与 API 在同一个 HTTP 服务下，避免 CORS 和跨服务部署。
- 前端 bundle 使用 hash 文件名并强缓存；HTML 使用 `no-cache` 弱缓存；source 保存原始上传字节，optimized/thumb 使用实体 ID + 内容 CRC32 文件名并强缓存；上传临时文件使用 UUIDv7。
- 公开页和后台共用前端入口，后台整体异步加载；公开页入口是 `/explore`，`/` 重定向到它。
- `/explore` 与 `/behind` 是同级页面；页面切换用隐藏 stage，而不是 fixed 覆盖。
- `/behind` 在 System Reports 之前有一本只读名单簿；`/member/<id>` 是单独的成员笔记本（CH. Member），从公开页 PhotoCard 的头像或昵称进入，返回时换台回 `/explore`。两者都只读 ClientPool。`/staff` 是参与项目的人的留言（CH. Staff），从 Behind 页左上角的“D”按钮进入，返回时换台回 `/behind`；内容写死在前端，不读任何接口。
- `/explore/cancelSubmission` 是挂载在 Explore 页面上的固定全屏取消投稿覆盖层，不会卸载底层 Explore；进入和返回 Explore 时复用 `ChannelTransition` 播放 CRT 换台特效。旧 `/cancelSubmission` 与 `/removingSubmission` 会重定向到这里。
- 图片分三类：`source` 原图、`optimized` 全尺寸 SDR/HDR AVIF、`thumb` SDR AVIF 缩略图和 PNG 微型预览。受理、图片调度和 HDR 实现见 [images.md](images.md)。
- 后台保持轻依赖和工具化，不套用公开页视觉风格。
- 后端通过 dispatch action 执行业务，admin action 只能从 admin 路由调用。
- storage 是单实例 JSON + 图片池；同一 storage 只允许一个进程写。
- 旧 `server/`、`web/` 已从当前分支移除，归档在 `legacy-v3` 分支，不再继续开发。

公开页的视觉风格和设计原则见 [designs.md](designs.md)。

## 术语

相册、稿件、成员、投稿、投票、dispatch、instance 配置等术语见 [glossary.md](glossary.md)。

## 文档索引

| 文档 | 内容 |
|---|---|
| [README.md](../README.md) | 项目入口、快速开始 |
| [docs/introduction.md](introduction.md) | 项目结构、架构、技术栈、文档索引 |
| [docs/configure.md](configure.md) | 环境、安装、命令、环境变量、instance 配置、缓存 |
| [docs/deploy.md](deploy.md) | GitHub Actions 镜像发布、服务器部署、数据迁移、nginx、升级和回滚 |
| [docs/api.md](api.md) | HTTP 接口、dispatch action、上传和错误码 |
| [docs/auth.md](auth.md) | 后台登录、JWT、权限边界 |
| [docs/troubleshooting.md](troubleshooting.md) | 常见问题排查 |
| [docs/designs.md](designs.md) | 设计原则与公开页 UI 风格 |
| [docs/images.md](images.md) | 图片处理：后端派生图尺寸与上限、前端拍立得尺寸估算、横长图竖贴、竖长摆正 |
| [docs/glossary.md](glossary.md) | 领域术语简表 |
| [TODOS.md](../TODOS.md) | 当前状态、范围、后续待办 |
| [AGENTS.md](../AGENTS.md) | AI agent 工作边界和验证要求 |
