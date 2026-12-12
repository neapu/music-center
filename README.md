# Music Center（服务端）

基于 Node.js、Express、SQLite（`node:sqlite`）、WebSocket 与 `mpv` JSON IPC 构建的本地高解析音乐与 CD 播放中心服务端。支持无损曲库管理、歌单持久化、多端实时播控同步、USB CD 光驱热插拔与瞬切播放，并可在生产环境直接托管同级前端客户端 [`music-center-web`](../music-center-web)。

---

## 核心能力

- **曲库与流式上传**：
  - 原始二进制流上传音频，服务端流式计算 SHA-256 校验落盘，自动防重复（`409 Conflict`）。
  - 支持封面、歌词独立流式上传与基于引用计数的自动去重清理。
  - 元数据局部修改（禁止篡改 `hash`、`ext`、`duration`、`bitrate` 等固有属性）。
- **歌单管理（多对多）**：
  - 支持自由创建/编辑/删除歌单，同一首音乐可归属多个歌单，歌单内自动去重。
  - 支持批量添加曲目、移除曲目、自由重排曲目顺序；曲库删除歌曲时通过外键 `ON DELETE CASCADE` 自动清理所有关联歌单。
- **实时播放控制（`mpv` + WebSocket）**：
  - WebSocket `/ws/player` 提供多端实时状态同步、进度节流推送、`requestId` 指令确认与错误反馈。
  - 支持 5 种播放模式：`sequence`（顺序）、`list_loop`（列表循环）、`single_loop`（单曲循环）、`shuffle`（随机）、`single_once`（播完当前停止）。
  - **CD 常驻会话与无缝衔接**：同一张 CD 盘内切歌直接走 `mpv` `seek`，避免重复开关光驱；相邻音轨顺序播放自动无缝衔接（Gapless）。
- **USB CD 光驱支持**：
  - 通过 `udevadm monitor` 实时监听 USB 光驱热插拔与换盘/退盘，自动重置旧盘播放会话并广播 `cd_status`。
  - 优先通过 Linux 内核 `CDROMREADTOCHDR` / `CDROMREADTOCENTRY` `ioctl` 读取精确整数 LBA 扇区 TOC，计算稳定、标准的 MusicBrainz `discId`。
  - 支持将前端匹配或手动编辑的光盘专辑、音轨与封面信息按 `discId` 持久化到本地 SQLite，下次插盘自动命中缓存。
- **背景图与系统监控**：
  - 服务端背景图去重存储与列表查询。
  - 健康检查（`/api/v1/health`）与系统/磁盘空间监控（`/api/v1/sys/info`）。
- **只读静态资源与前端托管**：
  - 只读暴露 `/static/cover`、`/static/lyrics`、`/static/background`（不暴露 `music/` 音频目录与 `music.db`）。
  - 生产环境自动检测并托管前端 `dist` 构建产物，同源访问无需跨域配置。

---

## 运行环境要求

- **Node.js**：`>= 22`（使用内置 `node:sqlite`）
- **mpv**：用于音频与 CDDA 播放（需在 `PATH` 中，或通过 `MPV_PATH` 指定）
- **Linux CD 光驱支持（可选）**：`lsblk`、`udevadm`、`eject`、`python3`（用于精确 `ioctl` TOC 读取）

---

## 一键生产部署与升级

提供自包含的部署脚本 [`scripts/deploy.sh`](./scripts/deploy.sh)，自动检查环境、拉取前后端仓库并编译、生成 `.env` 配置并注册 `systemd` 用户服务（重复运行即可原地升级或切换版本，且自动保留 `.env` 与数据目录）。

### 从 GitHub 部署

```bash
# 部署默认版本（master）
curl -fsSL https://raw.githubusercontent.com/neapu/music-center/master/scripts/deploy.sh | bash

# 指定前后端统一版本 Tag（如 v1.0.0）
curl -fsSL https://raw.githubusercontent.com/neapu/music-center/v1.0.0/scripts/deploy.sh | bash -s -- --version v1.0.0

# 分别指定前后端版本与端口
curl -fsSL https://raw.githubusercontent.com/neapu/music-center/master/scripts/deploy.sh | bash -s -- \
  --server-version v1.0.0 \
  --web-version v1.0.1 \
  --port 8080
```

### 从 Gitee 部署（国内网络推荐）

```bash
# 从 Gitee 部署指定版本 Tag
curl -fsSL https://gitee.com/neapu/music-center/raw/master/scripts/deploy.sh | bash -s -- --source gitee --version v1.0.0

# 从 Gitee 部署默认 master
curl -fsSL https://gitee.com/neapu/music-center/raw/master/scripts/deploy.sh | bash -s -- --source gitee
```

### 常用运维与安全卸载

```bash
# 查看运行状态 / 实时日志 / 重启
systemctl --user status music-center.service
journalctl --user -u music-center.service -f
systemctl --user restart music-center.service

# 安全卸载（仅移除程序与 systemd 服务，默认保留 ~/.local/music-center 数据目录）
bash ~/.local/share/music-center/music-center/scripts/uninstall.sh
```

---

## 本地开发与手动构建

### 安装依赖

```bash
npm install
# 或 yarn install
```

### 开发模式

```bash
npm run dev
```

默认监听 `http://localhost:3000`（HTTP API 与 WebSocket 共用端口）。

### 生产模式（含前端静态托管）

```bash
# 1. 先在同级前端目录构建产物
cd ../music-center-web && npm run build

# 2. 编译并启动服务端
cd ../music-center
npm run build
npm start
```

启动后直接访问 `http://localhost:3000` 即可使用完整 Web 客户端。

---

## 环境变量配置

可在项目根目录创建 `.env` 文件或直接通过环境变量传入：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 与 WebSocket 服务监听端口 |
| `STORAGE_PATH` | `~/.local/music-center` | 数据与媒体存储根目录 |
| `MPV_PATH` | `mpv` | `mpv` 可执行文件路径 |
| `PROGRESS_INTERVAL_MS` | `500` | WebSocket 播放进度推送节流间隔（毫秒） |
| `CD_DEVICE` | （自动检测） | 默认光驱设备路径（如 `/dev/sr0`） |
| `CD_WATCH` | `true` | 是否启用 `udevadm monitor` 监听光驱热插拔（设为 `false` 关闭） |
| `CD_PARANOIA` | `0` | `mpv` CDDA 纠错级别（`0` 最快适合完好盘，`1`/`2` 适合划痕盘） |
| `CLIENT_DIST_PATH` | `../music-center-web/dist` | 生产环境托管的前端构建产物目录 |

---

## 存储目录结构

位于 `STORAGE_PATH` 下：

```text
<STORAGE_PATH>/
├── music.db          # SQLite 数据库（WAL 模式：music / playlist / playlist_track / cd_disc / cd_track）
├── music/            # 音频文件 <sha256>.<ext>（不对外提供 HTTP 下载）
├── cover/            # 封面图片 <sha256>.<ext>（只读路由 /static/cover/:fileName）
├── lyrics/           # 歌词文件 <sha256>.<ext>（只读路由 /static/lyrics/:fileName）
└── background/       # 氛围背景图 <sha256>.<ext>（只读路由 /static/background/:fileName）
```

---

## 接口概览

完整请求/响应格式、错误码与 WebSocket 协议请查阅：
- 详细接口文档：[docs/api.md](./docs/api.md)
- OpenAPI 规范：[docs/openapi.yaml](./docs/openapi.yaml)

| 模块 | 主要路径 |
| --- | --- |
| 曲库管理 | `GET/POST /api/v1/music`、`GET/PATCH/DELETE /api/v1/music/:hash` |
| 封面与歌词 | `PUT/DELETE /api/v1/music/:hash/cover`、`PUT/DELETE /api/v1/music/:hash/lyrics` |
| 歌单管理 | `GET/POST /api/v1/playlists`、`GET/PATCH/DELETE /api/v1/playlists/:id`、`POST /tracks`、`DELETE /tracks/:hash`、`PUT /tracks/order` |
| CD 光驱 | `GET /api/v1/cd`、`POST /api/v1/cd/eject`、`PUT /api/v1/cd/metadata`、`PUT/DELETE /api/v1/cd/cover` |
| 背景图 | `GET/POST /api/v1/background` |
| 系统与健康 | `GET /api/v1/health`、`GET /api/v1/sys/info` |
| 实时播控 | `ws://<host>:<port>/ws/player` |

---

## 常用脚本

```bash
npm run dev        # 开发热重载启动
npm run typecheck  # TypeScript 类型检查
npm run build      # 编译输出到 dist/
npm start          # 运行生产构建产物
```
