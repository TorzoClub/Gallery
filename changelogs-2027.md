# Torzo Gallery 4.4.1

- 发布日期：2027-01-03
- 版本：`4.4.1`
- Git tag：`v4.4.1`
- 对比基准：`v4.4.0` (`6d92566`)
- 对比链接：https://github.com/TorzoClub/Gallery/compare/v4.4.0...v4.4.1

## 概览

4.4.1 是 4.4.0 的补丁版本：把图片处理超时从固定的 180 秒改为 `.env` 可配置、默认 1800 秒，修复慢速服务器上 12MP HEIC 的全尺寸 AVIF 编码在 180 秒时被终止、连续 3 次后进入失败态的问题；同时提前预载“大感谢”图片，并在投稿上传期间暂停新的瀑布流图片下载，减少投稿完成后的图片等待和带宽争用。

本次没有 storage schema、公开 API 或必需环境变量变更。新增可选的 `IMAGE_PROCESSING_TIMEOUT_SECONDS`。

## 图片处理超时

- 新增环境变量 `IMAGE_PROCESSING_TIMEOUT_SECONDS`，单位秒，默认 `1800`（30 分钟）。
- 图片转换 worker 的外部命令和 worker 内处理步骤分别独立计时；超时后父进程终止 worker，并把当前阶段计为一次失败；连续失败 3 次后停止自动重试，后台仍可通过“重新生成图片”重建。
- 4.4.0 中该上限写死为 180 秒；低性能 VPS 上缩略图可以完成，但全尺寸 SDR AVIF 编码可能超过 180 秒。4.4.1 把转换 watchdog 默认提高到 1800 秒，并允许在 `.env.production` 中覆盖；修改后需重启 API。
- 仅 worker 之外的启动、工具探测等辅助命令保留 180 秒短超时；图片处理超时不改变上传、普通 dispatch、nginx 或 Vitest 的超时。
- 同步更新 `.env.example`、配置与图片处理文档、故障排查文档，并增加默认值、自定义值和超时计时的测试。

## 投稿体验

- 点击“是的吧我要参加”后立即预载“大感谢”图片，不再等待 QQ 确认。
- 新增关键图片串行通道：大感谢预载（下载并解码）和投稿上传 XHR 全程串行执行；普通瀑布流图片只在真正开始下载时经过该通道，下载过程本身不占用通道。上传期间新的瀑布流下载会等待，已在途的下载继续。
- 预载 30 秒超时；失败或超时回退原始资源 URL，并允许再次尝试。预载成功后，大感谢直接使用缓存的 blob URL。
- 上传接入 `SubmissionLifetime` 的 abort signal：离开投稿或换台时中止上传 XHR 并释放关键通道。
- 新增 4 个前端纯逻辑测试，覆盖关键任务先完成、触发普通下载后立即释放通道、触发失败后通道可复用，以及上传阻塞期间不触发瀑布流下载。

## 接口、配置与升级

- 无 storage schema 变更，不需要迁移；无公开 API 变化。
- 没有新增必需环境变量。`IMAGE_PROCESSING_TIMEOUT_SECONDS` 可选，默认 1800 秒；在 `.env.production` 中配置后需重启 API。
- 版本号更新：
  - `package.json` → `4.4.1`
  - `index.html` 静态资源 query → `v=4.4.1`
  - `resources/report-card.html` 与 ReportCard 默认 Version 行 → `v4.4.1`
- Git tag：`v4.4.1`

## 验证

本版本发布前验证通过：

```text
pnpm typecheck  通过
pnpm lint       0 errors，2 warnings
pnpm test       45 个测试文件，328 通过 / 10 跳过
pnpm build      通过
docker build --target check .
                45 个测试文件，338 通过（含 HDR / HEIC）
```

说明：

- lint 警告为既有组件告警，不阻塞发布。
- 宿主测试跳过的 10 项需要 libavif 工具；Docker check 中全部通过。
- 当前仍没有浏览器 UI 自动化测试；本次为超时 watchdog 和前端图片串行通道补充了纯逻辑测试。

## 已知限制

- 其余已知限制与 4.4.0 相同；Pillow 13.0.0 的 1 条 moderate Dependabot 告警仍需等待上游修复。
- 线上已进入失败态的相片不会因重启自动解除；发布后需要在后台执行“重新生成图片”。

# Torzo Gallery 4.4.0

- 发布日期：2027-01-03
- 版本：`4.4.0`
- Git tag：`v4.4.0`
- 对比基准：`v4.3.0` (`312900a`)
- 对比链接：https://github.com/TorzoClub/Gallery/compare/v4.3.0...v4.4.0

## 概览

与 4.3.0 相比，4.4.0 重做了投稿的处理与呈现：新投稿和换图在原图和正式相片都落盘后即受理，不再等待缩略图、SDR 和 HDR 转换；公开墙按 `RECEIVED` → `THUMB_READY` → `READY` 原位显影，换图受理后旧图立即撤下，缩略图或 SDR 连续失败 3 次后显示“啊哦，图片处理失败”。

投稿表单加入吸入式投稿机，完成后显示图片版“大感谢”、彩纸和拉炮声；换图时本人视图延迟到彩炮开始才切换到新状态。图片转换改为子进程分阶段执行、按优先级排队，并支持取消、抢占和重启恢复。工程上升级 Node.js 26.13.0、pnpm 12.18.0、vait 5、Hono、React Router、Vite 和 Pillow，补齐 GHCR 镜像发布与生产部署文档，并修复 gallery 边界定时器溢出。

本版本没有 storage schema 迁移，也没有新增必需环境变量；新增可选开发变量 `SUBMISSION_STAGE_DELAY_MS`。Node.js 与 pnpm 的最低版本提高。

## 投稿与换图

### 新投稿

- `/explore` 投稿改为调用 `acceptSubmission`：先校验并保存原图，再写入正式 Photo；两者都落盘才受理成功并推送 SSE，不等图片转换。
- 受理请求带 `request_id`，相同内容重试复用同一次结果；结果不明时可以点“确认投稿”，不重新上传文件。`request_id` 相同但内容不同返回 `409 CONFLICT`。
- 投稿表单活跃期间使用 `submissionIntent` 租约，让服务器优先处理这次投稿：租期 60 秒，活跃时每 20 秒续租，提交或离开时释放；新稿的缩略图、SDR、HDR 分别走 P0、P1、P2。
- 截止时间按受理请求到达服务端的时刻判断；上传、确认 QQ 和登记意向都不占投稿名额。意向失效不影响受理。
- 继续保留同步的 `submitPhoto`；只改介绍的 `updateSubmission` 仍同步完成，不进入投稿机，也不发送换图意向。

### 换图

- 投稿期内编辑已有投稿并选择新图时，改用 `acceptSubmissionEdit`：新原图和 Photo 落盘即受理，保留 Photo id、index、作者、原投稿 fingerprint 和全部投票记录。
- 受理成功后 `processing_status` 重置为 `RECEIVED`、失败次数清零、`has_hdr_optimized` 置为 `false`；未传描述时保留当前描述。
- 旧图的原图、SDR/HDR、缩略图和微型预览受理后立即删除，旧图片 URL 返回 404，不回滚旧图。
- 新旧图片字节完全相同时不重置状态、不重新排队，只消费临时文件并记录幂等键。
- 结果不明时使用同一 `request_id` 重试；仍不确定时可以点“确认修改”，不重新上传。
- 同一相片在 `PROCESSING` 时再次换图，会取消这张相片的旧转换任务，包括正在运行的旧 P0；取消不计失败。其他相片的 P0 仍同级 FIFO 排队，换图受理不会被旧任务阻塞。
- 新增 `pending-receipts/` 和 `pending-replacements/` 崩溃恢复目录：受理中断后清理未提交的原图/预览，换图中断后在重启时补删旧图。不要手动清空这两个目录。

### 公开页显影与失败态

- `RECEIVED` 按原图宽高留好相框，用浏览器提供的 16px 预览样本计算平均色，并保存最大长边 16px 的微型预览 PNG；没有预览时使用平均色或暖灰占位，显示“正在准备中”。
- `THUMB_READY` 时缩略图解码后原位显清，前两态都贴绿色 `PROCESSING` 胶带。点击缩略图翻到背面显示“图像正在处理中，请稍后”，圆环从 5 倒数 5 秒，不请求大图；重复点击不重置计时。
- `READY` 后开放大图，绿色胶带用 180ms 撕掉，再贴米黄色胶带；支持 HDR 的屏幕且有 HDR optimized 时改贴蓝色 HDR 胶带。只换胶带，不重播相片入场。
- 新上墙的相片只显影一次；首屏、历史相片、重连和减少动态效果时直接显示当前可用图，SSE 跳过中间状态不补播。
- 缩略图或 SDR 连续失败 3 次后停止自动重试，公共页在保留位置显示“啊哦，图片处理失败”。失败卡片不可点击、不可聚焦、不打开大图、不翻面；绿色胶带、原图下载和投票磁粒仍可用。
- 公共页只暴露 `processing_failed`，不返回失败次数和错误细节；后台保留 `processing_failures` 和重建入口，重建成功或再次换图后失败标签消失。HDR 失败回退 SDR、抢占和取消旧任务都不计为失败。
- 历史相片从已有缩略图低优先级补齐平均色和微型预览，不做全量重编码。

## 吸入式投稿机与大感谢

- `/explore` 新投稿和换图改为“相纸在上、机器在下”的吸入式投稿机：提交后立即开始进纸和网络请求，进纸进度受 XHR 上传进度约束，每秒最多推进 20%，最快 5 秒吸完，断流时停止推进。
- LCD 增加分段进度、“上传中”和“确认中”状态；进纸停在 99%，状态变为“确认中”时 LCD 亮满，等待服务器确认。上传和请求都成功后亮绿灯、显示“已完成”并播放成功音。
- 成功后停留 3000ms，再用 600ms 滚到页顶，到顶后切到“大感谢”；已经在页顶时不额外等待滚动。减少动态效果时只更新 LCD 和指示灯，完成后直接回顶。
- 失败时停机并复原相纸和介绍，不播放成功音；结果不明时显示“确认投稿”/“确认修改”，复用原请求。换台会停止进纸、音效和待执行滚动。
- “大感谢”文案换成图片，顶部留白 28px，图片从下往上滑入 600ms；图片开始滑入时从屏幕两侧喷出共 68 片彩纸、卷带和星形纸屑，并播放拉炮“啪”声。
- 本人墙上结果在 `ThanksImage` 的 `animationstart` 时更新，不再等待固定 2 秒：新投稿按最新状态出现，换图时本人仍看到旧图直到彩炮开始；其他观众在换图受理成功时就看到旧图撤下。离开、换台、请求失败或图片加载失败会释放延迟。
- 后台新增相片、替换图片和上传成员头像只在原按钮显示 XHR 百分比，不加入进纸、停留和回顶动画。

## 图片处理与调度

- 同一实例仍只执行一个图片转换阶段；新投稿和换图的缩略图优先（P0），其次 SDR（P1）、HDR（P2），后台维护与历史补色排在最后（P3）。图片队列改用 vait 5 的 `Conveyor`，保留优先级。
- 耗时转换改为在子进程组中执行，只写临时产物；主进程独占正式写入。发布前核对 Photo id、原图版本和任务代次，撤稿、换图或重建后的旧结果不能覆盖新数据。
- 重启后按 Photo 状态核验产物，为 `RECEIVED`、`THUMB_READY` 补缺失阶段。被抢占或取消的任务只重做受影响的阶段；低内存环境下优先保证新稿缩略图。
- 图片响应从整块 `fs.readFile` 改为流式 `Readable` 并返回 `Content-Length`，不再把整张原图或派生图读入内存。
- 修复首屏瀑布流早于 `refreshed` 信号时图片队列不启动的问题，启动后按可见性补排一次优先级。
- 派生图 URL 的 `?v=` 继续覆盖 instance 配置，并新增覆盖 `AVIF_MAX_DIMENSION` 和 `MIN_DERIVED_SHORT_EDGE`；图片派生常量变化时 URL 同步变化。
- HDR 与 HEIC 的生成、判定和回退规则不变；转换仍在 Docker 镜像内使用 libavif、pillow_heif 和 apple-hdr-heic。

## 界面与细节

- PhotoCard 新增 HDR 胶带：只在 `READY` 且相片有 HDR optimized、当前屏幕匹配 `(dynamic-range: high)` 时显示淡透明蓝色胶带；字样按胶带尺寸绝对定位，只渲染与胶带相交的字。SDR 屏幕或普通相片仍使用米黄色胶带。
- 纸胶带抽成独立组件，公开页与后台共用；失败重试图标改为本地 SVG，碎纸机样张也改用本地图标，移除 `@tabler/icons-react`。
- 公开页自动列数的宽屏断点从 1900px 改为 1535px；后台瀑布流布局按 1535px 封顶，布局未变时不重建组件。
- 碎纸机层改为贴视口底边 32px 锚定，纸张向上延伸，超长图不再把机器顶出视口。
- 相片头像内阴影从 6px / 0.5 减小到 3px / 0.3；螺丝旋转渐变换成 CSS 变量色标；刷新图表与“重试”的间距调整为 3px；LCD 去掉独立底框、圆角和阴影。
- PWA manifest 名称改为中文“同装相册”；Staff 页补充 Vec 的十周年感言，并新增 J·C 和 NT 的留言。

## 接口与数据

- 新增公开 mutation：`acceptSubmission`、`acceptSubmissionEdit`、`submissionIntent`；旧 `submitPhoto`、`updateSubmission`、`cancelSubmission` 继续保留。
- `PhotoDTO` 和 `ClientPhotoBase` 新增 `processing_status`、`average_color`、`preview_url` 和 `processing_failed`；后台额外保留 `processing_failures`。
- `thumb`、`thumb_url`、`src_optimized` 在未就绪时返回空字符串，客户端不能拿空字符串发请求；`thumb` 路径现在也可能是 `image/png` 的微型预览。
- 相片处理状态推进时 `updated_at` 严格递增；SSE 重连可能直接收到 `READY`，中间状态不补播。
- storage 仍为 schema v2，旧 v2 相片缺少 `processing_status` 时按 `READY` 读取；新写入的记录包含处理状态、失败计数以及换图幂等字段。
- 新投稿将临时文件硬链接到 `source/`，`temp/` 和 `source/` 必须在同一支持硬链接的文件系统上；建议整体挂载整个 storage。
- 没有新增必需环境变量。`SUBMISSION_STAGE_DELAY_MS` 默认 `0`，仅用于在 development 延迟每个实际执行的转换阶段，方便观察显影，生产环境建议保持关闭。

## 工程、依赖与发布

- 工具链升级到 Node.js 26.13.0 和 pnpm 12.18.0：`.nvmrc`、`engines`、`packageManager`、`@types/node`、tsup target、Docker 基础镜像、pnpm boot lockfile 和 `allowBuilds` 白名单同步更新。
- 依赖更新：Hono 4.13.28、`@hono/node-server` 2.1.11、React Router DOM 7.18.8、Vite 8.3.7、semver 7.8.6、vait 5.0.0、Pillow 13.0.0；移除 `@tabler/icons-react`。
- 新增 `.github/workflows` 的 GHCR 发布 job：推送 `v*` tag 时先执行 `docker build --target check .`，再构建 `runtime` 镜像并推送 `linux/amd64` 到 `ghcr.io/torzoclub/gallery`。稳定 tag 同时推 `latest`，带 `-` 的 tag 不推。
- 新增 `compose.server.yaml` 和 `docs/deploy.md`，覆盖 GHCR 权限、服务器目录、`.env.production`、storage 迁移、nginx、升级、回滚和验收。GHCR 包可见性仍需手动设置为 public 或配置带 `read:packages` 的凭据。
- 默认 `compose.yaml` 的 production 数据卷从命名卷改为 `./storage-migrated` 绑定挂载，并加入 `10m × 3` 的日志轮转；dev 编排固定镜像名、关闭自动重启，并开启 chokidar 轮询以适配 macOS bind mount。
- 修复 gallery 边界定时器：超过 Node.js 32 位上限的延迟会让 `setTimeout` 立即重复触发、写满磁盘；现在单次延迟限制在 2,147,483,647ms，到期后再计算剩余时间。
- 新增图片 worker 入口 `dist/server/image-worker.js`；宿主机部署时需保留完整 `dist/server/`，Docker 镜像会一并复制。
- 测试扩展到 44 个测试文件，新增受理、换图、处理状态、图片队列、图片子进程、微型预览、实例 hash、上传动画、大感谢和相片处理动效等覆盖。
- 新增 `changelogs-2027.md`，并在 README 文档索引中列出。

## 破坏性变更与升级

- Node.js 最低版本从 24.22.1 提高到 **26.13.0**，pnpm 最低版本从 10.24.0 提高到 **12.18.0**。pnpm 12 的 lockfile 是双 YAML 文档，pnpm 10 无法读取。
- 使用仓库默认 `compose.yaml` 的已有部署，需要先把原来的 `torzo-data` 命名卷数据迁移到 `./storage-migrated`，或在自有 compose 中继续使用原挂载；直接换用新 compose 会指向一个新的空目录。
- storage 仍为 v2，不需要运行 `pnpm update-storage`；旧 v2 相片缺少处理状态时按 `READY` 读取。
- 回滚到旧版本前，先停止服务并另存当前 storage。旧版严格校验不接受新写入的处理状态、失败计数和换图字段；即使同为 v2，回滚也要恢复与旧版本兼容的完整备份。
- 上传仍可能受代理限制；客户端上传 XHR 不设超时，普通 dispatch 请求为 360 秒。`acceptSubmission`、`acceptSubmissionEdit` 不等待编码，旧的同步 mutation 和后台重建仍会等待转换。nginx 对上传和 mutation 的代理超时建议至少 360 秒。
- 版本号更新：
  - `package.json` → `4.4.0`
  - `index.html` 静态资源 query → `v=4.4.0`
  - `resources/report-card.html` 与 ReportCard 默认 Version 行 → `v4.4.0`
- Git tag：`v4.4.0`

## 验证

本版本发布前验证通过：

```text
pnpm typecheck  通过
pnpm lint       0 errors，2 warnings
pnpm test       44 个测试文件，322 通过 / 10 跳过
pnpm build      通过
docker build --target check .
                44 个测试文件，332 通过（含 HDR / HEIC）
```

说明：

- lint 警告为既有组件告警，不阻塞发布。
- 宿主测试跳过的 10 项需要 libavif 工具；Docker check 中全部通过。
- 当前仍没有浏览器 UI 自动化测试；新投稿、换图和失败态已人工验收。
- `pnpm audit` 无已知 npm 告警；Python 侧仍有 1 条 Pillow moderate 告警，详见“已知限制”。

## 已知限制

- Pillow 13.0.0 仍有 1 条 moderate Dependabot 告警 `GHSA-rr9w-vmjp-9cg9`（ImageMath 对 mode-I 图的除/模运算可能触发硬件异常）；目前没有已发布修复版本，本次未处理。项目通过 `pillow_heif` 解码 HEIC。
- 生产 Docker 镜像的 ReportCard 仍显示 `githash: N/A`：`.dockerignore` 排除了 `.git`，当前构建尚未注入 Git SHA。
- storage 仍是单实例 JSON + 图片池，同一 storage 同时只允许一个 API 主进程写入。
- 图片转换仍按实例串行执行，同时只跑一个阶段；单张图片转换和排队时间可能很长。
- 服务器部署和 GHCR 包可见性仍需手动操作。
- HDR 的实际显示取决于浏览器和显示器对 `(dynamic-range: high)` 的支持；不支持时回退 SDR。
