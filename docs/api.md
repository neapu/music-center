# Music Center API 接口文档

本文档描述 `music-center` 后端服务对外提供的所有 HTTP 接口，包括音乐管理（上传、查询、修改、删除）、封面/歌词独立上传与删除，以及系统与健康检查接口。

> 机器可读规范见同目录下的 [openapi.yaml](./openapi.yaml)（OpenAPI 3.1.0）。

---

## 目录

- [1. 基础信息与通用约定](#1-基础信息与通用约定)
- [2. 数据模型](#2-数据模型)
- [3. 错误处理与状态码](#3-错误处理与状态码)
- [4. 音乐管理接口](#4-音乐管理接口)
  - [4.1 查询全部音乐列表](#41-查询全部音乐列表)
  - [4.2 查询单首音乐详情](#42-查询单首音乐详情)
  - [4.3 上传音乐（二进制流）](#43-上传音乐二进制流)
  - [4.4 修改音乐元数据](#44-修改音乐元数据)
  - [4.5 删除音乐](#45-删除音乐)
- [5. 封面与歌词管理接口](#5-封面与歌词管理接口)
  - [5.1 上传/替换音乐封面](#51-上传替换音乐封面)
  - [5.2 删除音乐封面](#52-删除音乐封面)
  - [5.3 上传/替换音乐歌词](#53-上传替换音乐歌词)
  - [5.4 删除音乐歌词](#54-删除音乐歌词)
- [6. 系统与健康检查接口](#6-系统与健康检查接口)
  - [6.1 健康检查](#61-健康检查)
  - [6.2 获取系统信息](#62-获取系统信息)
- [7. 播放控制 WebSocket 协议](#7-播放控制-websocket-协议)
  - [7.1 连接与广播约定](#71-连接与广播约定)
  - [7.2 客户端控制指令](#72-客户端控制指令)
  - [7.3 服务端推送消息](#73-服务端推送消息)
  - [7.4 播放模式说明](#74-播放模式说明)
- [8. CD 光驱与光盘接口](#8-cd-光驱与光盘接口)
  - [8.1 获取光驱与光盘音轨状态](#81-获取光驱与光盘音轨状态)
  - [8.2 弹出光盘](#82-弹出光盘)
  - [8.3 CD 元数据查询与环境变量配置](#83-cd-元数据查询与环境变量配置)
- [9. 背景图管理接口](#9-背景图管理接口)
  - [9.1 获取背景图列表](#91-获取背景图列表)
  - [9.2 上传背景图](#92-上传背景图)
- [10. 歌单管理接口](#10-歌单管理接口)

---

## 1. 基础信息与通用约定

- **默认服务地址**：`http://localhost:3000`（可通过环境变量 `PORT` 配置）
- **API 前缀**：`/api/v1`
- **数据编码**：
  - 音乐、封面、歌词上传接口的请求体为原始二进制流（`application/octet-stream`）；其余请求体与所有响应体均为 `application/json; charset=utf-8`。
  - 所有接口直接返回业务对象或数组，不套外层 `{ code, data }` 包装；发生错误时统一返回 `{ "error": "<错误信息>" }`。
- **文件存储规则**（`STORAGE_PATH` 默认为 `~/.local/music-center`）：
  - **音频文件**：`<STORAGE_PATH>/music/<musicHash>.<ext>`（上传时前端需传 `hash`，后端做 SHA-256 校验）。
  - **封面文件**：`<STORAGE_PATH>/cover/<fileHash>.<ext>`（后端按封面内容自动计算 SHA-256 命名，支持多首歌复用同一封面）。
  - **歌词文件**：`<STORAGE_PATH>/lyrics/<fileHash>.<ext>`（后端按歌词内容自动计算 SHA-256 命名，默认扩展名 `lrc`）。
  - **背景图文件**：`<STORAGE_PATH>/background/<fileHash>.<ext>`（后端按图片内容自动计算 SHA-256 命名，供客户端按需选择展示）。
  - **数据库**：`<STORAGE_PATH>/music.db`（SQLite WAL 模式），`cover` 和 `lrc` 字段存储对应的**文件名**（不含目录路径）。
  - **引用计数清理**：替换/删除封面、歌词或删除音乐时，仅当该封面/歌词文件不再被曲库中任何其他音乐引用时才会从磁盘删除。
  - **只读静态资源路由**：服务端额外暴露 `/static/cover/:fileName`、`/static/lyrics/:fileName`、`/static/background/:fileName` 用于前端读取封面、歌词与背景图（不暴露 `music/` 音频目录与 `music.db`）；生产环境下若存在前端构建目录（默认 `../music-center-web/dist`，可通过 `CLIENT_DIST_PATH` 配置），服务端直接托管 SPA 静态页面。
  - 本服务不提供音频下载接口，也不在服务端做列表筛选过滤（前端拿到全量列表后自行筛选）。
- **Hash 规范**：
  - 音乐 `hash` 为音频文件内容的 **SHA-256** 十六进制摘要（64 位 `[0-9a-fA-F]`），服务端会自动去空白并转小写。
- **扩展名规范**：
  - `ext` 允许带或不带前导 `.`（如 `mp3` 或 `.JPG`），服务端会自动去除前导 `.` 并统一转为小写，仅允许 1~16 位字母数字（`/^[a-z0-9]{1,16}$/i`）。

---

## 2. 数据模型

### `MusicInfo`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `hash` | `string` | 是 | 音频文件 SHA-256 哈希值（64 位小写十六进制），全局唯一主键，不可修改 |
| `ext` | `string` | 是 | 音频文件扩展名（不含 `.`，小写，如 `mp3`、`flac`），与磁盘文件名 `<hash>.<ext>` 绑定，不可修改 |
| `title` | `string` | 是 | 歌曲标题（非空字符串） |
| `artist` | `string` | 否 | 歌手 / 艺术家；未设置或清空时响应中不包含该字段 |
| `album` | `string` | 否 | 专辑名称；未设置或清空时响应中不包含该字段 |
| `duration` | `number` | 是 | 音频时长（秒，非负浮点数，如 `215.4`） |
| `bitrate` | `number` | 是 | 音频比特率（kbps，非负数值，如 `320`、`1411`） |
| `cover` | `string` | 否 | 封面文件名（位于 `cover/` 目录，如 `<fileHash>.jpg`）；未上传时响应中不包含该字段 |
| `lrc` | `string` | 否 | 歌词文件名（位于 `lyrics/` 目录，如 `<fileHash>.lrc`）；未上传时响应中不包含该字段 |

### `ErrorResponse`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `error` | `string` | 是 | 人类可读的错误描述信息 |

---

## 3. 错误处理与状态码

| HTTP 状态码 | 含义 | 常见触发场景 |
| --- | --- | --- |
| `200 OK` | 请求成功 | 查询、修改、删除、上传/删除封面与歌词、健康检查、系统信息 |
| `201 Created` | 资源创建成功 | 音乐上传并校验落盘成功 |
| `400 Bad Request` | 请求参数或内容不合法 | 缺少必填 Query 参数、hash/ext 格式非法、空上传流、SHA-256 校验不匹配、非法 JSON、在 `PATCH` 中尝试修改 `hash`/`ext`/`cover`/`lrc` |
| `404 Not Found` | 资源不存在 | 查询、修改、删除或上传封面/歌词时指定的音乐 `hash` 不存在 |
| `409 Conflict` | 资源冲突 | 上传的音乐 `hash` 在数据库中已存在（拒绝重复上传） |
| `500 Internal Server Error` | 服务器内部错误 | 未预期的磁盘 I/O 或数据库错误 |

错误响应示例：

```json
{
  "error": "SHA-256 hash mismatch: expected <expected_hash>, got <actual_hash>"
}
```

---

## 4. 音乐管理接口

### 4.1 查询全部音乐列表

获取当前曲库中的所有音乐元数据，按上传时间倒序排列（最新上传在前）。

- **URL**：`GET /api/v1/music`
- **请求参数**：无

#### 响应（`200 OK`）

```json
[
  {
    "hash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    "ext": "flac",
    "title": "夜曲",
    "artist": "周杰伦",
    "album": "十一月的萧邦",
    "duration": 226.5,
    "bitrate": 1411,
    "cover": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.jpg",
    "lrc": "a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3.lrc"
  },
  {
    "hash": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    "ext": "mp3",
    "title": "晴天",
    "duration": 269,
    "bitrate": 320
  }
]
```

#### 调用示例

```bash
curl -s http://localhost:3000/api/v1/music
```

---

### 4.2 查询单首音乐详情

根据 `hash` 获取单首音乐的元数据。

- **URL**：`GET /api/v1/music/:hash`

#### Path 参数

| 参数 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- |
| `hash` | `string` | 是 | 64 位十六进制 SHA-256 | 音乐唯一哈希 |

#### 响应

- **`200 OK`**：返回单个 `MusicInfo` 对象
- **`400 Bad Request`**：`hash` 格式非法
- **`404 Not Found`**：对应音乐不存在

---

### 4.3 上传音乐（二进制流）

以原始二进制流形式上传音频文件，基础元数据通过 URL Query 参数传递。封面和歌词不在此接口上传，上传音乐成功后再调用专用封面/歌词接口。

服务端边接收数据流边计算 SHA-256 并写入临时文件，传输完成后校验哈希是否与前端传入的 `hash` 一致：
- 校验通过：原子重命名为 `<STORAGE_PATH>/music/<hash>.<ext>` 并写入数据库，返回 `201`。
- 校验失败 / 空流 / 传输中断：立即删除临时文件，返回 `400`。
- 若 `hash` 已存在：直接返回 `409 Conflict`，拒绝重复上传。

- **URL**：`POST /api/v1/music`
- **请求头**：`Content-Type: application/octet-stream`
- **请求体**：音频文件的原始二进制字节流（不可为空）

#### Query 参数

| 参数 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- |
| `hash` | `string` | 是 | 64 位十六进制字符串 | 前端预先计算的音频文件 SHA-256 哈希 |
| `ext` | `string` | 是 | 1~16 位字母数字（可带前导 `.`） | 音频文件扩展名，如 `mp3`、`flac`、`m4a` |
| `title` | `string` | 是 | 去除首尾空白后非空 | 歌曲标题 |
| `duration` | `number` | 是 | 有限非负数字（`>= 0`） | 音频时长（秒） |
| `bitrate` | `number` | 是 | 有限非负数字（`>= 0`） | 音频比特率（kbps） |
| `artist` | `string` | 否 | 字符串 | 歌手 |
| `album` | `string` | 否 | 字符串 | 专辑 |

#### 响应

- **`201 Created`**：返回创建成功的 `MusicInfo`
- **`400 Bad Request`**：参数缺失/非法、空流或 SHA-256 不匹配
- **`409 Conflict`**：该 `hash` 对应的音乐已存在

```json
{
  "hash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  "ext": "mp3",
  "title": "夜曲",
  "artist": "周杰伦",
  "album": "十一月的萧邦",
  "duration": 226.5,
  "bitrate": 320
}
```

#### 调用示例（cURL）

```bash
HASH=$(sha256sum song.mp3 | awk '{print $1}')

curl -X POST \
  "http://localhost:3000/api/v1/music?hash=${HASH}&ext=mp3&title=%E5%A4%9C%E6%9B%B2&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6&duration=226.5&bitrate=320" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @song.mp3
```

---

### 4.4 修改音乐元数据

局部更新指定音乐的基础元数据（仅更新请求体中传入的字段，未传入的字段保持不变）。

- **URL**：`PATCH /api/v1/music/:hash`
- **请求头**：`Content-Type: application/json`

#### Path 参数

| 参数 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- |
| `hash` | `string` | 是 | 64 位十六进制 SHA-256 | 音乐唯一哈希 |

#### Body 参数（JSON 对象）

| 字段 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- |
| `title` | `string` | 否 | 去除首尾空白后非空 | 新歌曲标题 |
| `artist` | `string \| null` | 否 | 字符串或 `null` | 新歌手；传 `null` 清空该字段 |
| `album` | `string \| null` | 否 | 字符串或 `null` | 新专辑；传 `null` 清空该字段 |

> **注意**：`hash`、`ext`、`duration`、`bitrate` 为音频固有属性，不可修改；`cover` 与 `lrc` 请使用第 5 节的专用上传/删除接口管理，在 `PATCH` 中传入这些字段会返回 `400 Bad Request`。

#### 响应

- **`200 OK`**：返回更新后的完整 `MusicInfo`
- **`400 Bad Request`**：参数非法、包含不可修改字段或 `cover`/`lrc`
- **`404 Not Found`**：对应音乐不存在

#### 调用示例

```bash
curl -X PATCH \
  http://localhost:3000/api/v1/music/b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9 \
  -H "Content-Type: application/json" \
  -d '{"title": "夜曲 (Remastered)", "artist": null}'
```

---

### 4.5 删除音乐

从数据库中删除音乐记录，删除磁盘上的音频文件 `<STORAGE_PATH>/music/<hash>.<ext>`，并在关联的封面/歌词文件不再被其他音乐引用时一并清理。

- **URL**：`DELETE /api/v1/music/:hash`

#### 响应

- **`200 OK`**：`{ "deleted": true, "hash": "<hash>" }`
- **`400 Bad Request`**：`hash` 格式非法
- **`404 Not Found`**：对应音乐不存在

---

## 5. 封面与歌词管理接口

### 5.1 上传/替换音乐封面

以原始二进制流上传封面图片，无需前端传 hash。服务端流式计算封面文件的 SHA-256，将其保存到 `<STORAGE_PATH>/cover/<fileHash>.<ext>`，并在数据库中将音乐的 `cover` 字段更新为 `<fileHash>.<ext>`。

- 若内容相同的封面文件已存在，直接复用该文件（多首歌可共享同一张专辑封面）。
- 若该音乐原本已有其他封面且旧封面不再被其他音乐引用，服务端会自动删除旧封面文件。

- **URL**：`PUT /api/v1/music/:hash/cover`
- **请求头**：`Content-Type: application/octet-stream`
- **请求体**：封面图片原始二进制流（不可为空）

#### Path / Query 参数

| 参数 | 位置 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `hash` | path | `string` | 是 | 64 位十六进制 SHA-256 | 目标音乐的哈希 |
| `ext` | query | `string` | 是 | 1~16 位字母数字（可带前导 `.`） | 图片扩展名，如 `jpg`、`png`、`webp` |

#### 响应

- **`200 OK`**：返回更新后的完整 `MusicInfo`（其中 `cover` 为 `<fileHash>.<ext>`）
- **`400 Bad Request`**：`hash`/`ext` 非法、缺少 `ext` 或上传流为空
- **`404 Not Found`**：目标音乐不存在

#### 调用示例

```bash
curl -X PUT \
  "http://localhost:3000/api/v1/music/b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9/cover?ext=jpg" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @cover.jpg
```

---

### 5.2 删除音乐封面

清除指定音乐的封面关联（`cover` 置空）；若原封面文件不再被其他音乐引用，同步从 `<STORAGE_PATH>/cover/` 删除。

- **URL**：`DELETE /api/v1/music/:hash/cover`

#### 响应

- **`200 OK`**：返回更新后的完整 `MusicInfo`（不再包含 `cover` 字段）
- **`400 Bad Request`**：`hash` 格式非法
- **`404 Not Found`**：目标音乐不存在

---

### 5.3 上传/替换音乐歌词

以原始二进制流上传歌词文件，无需前端传 hash。服务端流式计算歌词文件的 SHA-256，保存到 `<STORAGE_PATH>/lyrics/<fileHash>.<ext>`（默认 `ext` 为 `lrc`），并在数据库中将音乐的 `lrc` 字段更新为 `<fileHash>.<ext>`。

- 若内容相同的歌词文件已存在则直接复用；替换时若旧歌词文件无其他引用则自动删除。

- **URL**：`PUT /api/v1/music/:hash/lyrics`
- **请求头**：`Content-Type: application/octet-stream`
- **请求体**：歌词文件原始二进制流（不可为空）

#### Path / Query 参数

| 参数 | 位置 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `hash` | path | `string` | 是 | 64 位十六进制 SHA-256 | 目标音乐的哈希 |
| `ext` | query | `string` | 否 | 1~16 位字母数字（默认 `lrc`） | 歌词文件扩展名，如 `lrc`、`txt` |

#### 响应

- **`200 OK`**：返回更新后的完整 `MusicInfo`（其中 `lrc` 为 `<fileHash>.<ext>`）
- **`400 Bad Request`**：`hash`/`ext` 非法或上传流为空
- **`404 Not Found`**：目标音乐不存在

#### 调用示例

```bash
curl -X PUT \
  "http://localhost:3000/api/v1/music/b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9/lyrics" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @song.lrc
```

---

### 5.4 删除音乐歌词

清除指定音乐的歌词关联（`lrc` 置空）；若原歌词文件不再被其他音乐引用，同步从 `<STORAGE_PATH>/lyrics/` 删除。

- **URL**：`DELETE /api/v1/music/:hash/lyrics`

#### 响应

- **`200 OK`**：返回更新后的完整 `MusicInfo`（不再包含 `lrc` 字段）
- **`400 Bad Request`**：`hash` 格式非法
- **`404 Not Found`**：目标音乐不存在

---

## 6. 系统与健康检查接口

### 6.1 健康检查

检查服务存活状态及运行时长。

- **URL**：`GET /api/v1/health`

#### 响应（`200 OK`）

```json
{
  "status": "ok",
  "uptime": 123.456,
  "timestamp": "2026-12-12T14:15:00.000Z"
}
```

---

### 6.2 获取系统信息

获取当前服务端包元信息、操作系统信息以及存储目录（`STORAGE_PATH`）所在文件系统的总空间与剩余可用空间（单位：字节）。

- **URL**：`GET /api/v1/sys/info`

#### 响应（`200 OK`）

```json
{
  "package": {
    "name": "music-center",
    "version": "1.0.0"
  },
  "os": {
    "platform": "linux",
    "arch": "x64"
  },
  "storage": {
    "total": 536870912000,
    "free": 214748364800
  }
}
```

---

## 7. 播放控制 WebSocket 协议

播放后端基于 `mpv` JSON IPC 驱动，通过 WebSocket 提供实时控制与状态推送，协议已兼容后续 CD 播放（`source: "cd"`）扩展。

### 7.1 连接与广播约定

- **连接地址**：`ws://localhost:3000/ws`（与 HTTP 服务共用端口；同时保留旧路径 `/ws/player` 作为兼容别名，与 `/ws` 共享同一广播连接池）
- **消息格式**：UTF-8 JSON 文本帧
- **多客户端同步**：
  - 新客户端连接成功后，服务端立即单播当前完整播放状态快照（`type: "state"`, `reason: "connect"`）以及当前数据同步版本号（`type: "sync_meta"`, `data: { revision }`）。
  - 任一客户端触发的播放状态变化、CD 状态变化、以及曲库/歌单/背景图变更都会以增量事件形式广播给所有已连接客户端。
  - 客户端断线重连后收到 `sync_meta` 时，若 `revision` 与断线前记录不一致，可静默拉取一次最新列表兜底。
- **请求关联（可选）**：客户端可在任意控制指令中携带 `requestId` 字符串，服务端执行成功后单播 `{ "type": "ack", "requestId": "...", "action": "..." }`，失败时单播带相同 `requestId` 的 `error` 消息。

### 7.2 客户端控制指令

| `action` | 参数 | 说明 |
| --- | --- | --- |
| `play` | `source?: "library" \| "cd"`（默认 `"library"`）<br>`playlist?: Array<string \| number>`（`library` 必填歌曲 `hash` 数组；`cd` 为音轨号数组，省略则默认整盘所有音频音轨 `[1..N]`）<br>`index?: number`（默认 `0`）<br>`device?: string`（`cd` 可选，省略自动选择首个已连接光驱） | 设置播放源与播放列表，并从 `index` 对应曲目开头开始播放；无光驱或无音频盘时返回明确错误且不影响当前播放 |
| `pause` | 无 | 暂停播放 |
| `resume` | 无 | 恢复播放（若当前为 `stopped` 且有播放列表，则从当前 `currentIndex` 重新播放） |
| `toggle` | 无 | 播放/暂停切换 |
| `stop` | 无 | 停止播放（进度归零，保留当前播放列表与索引） |
| `next` | 无 | 手动切到下一首 |
| `prev` | 无 | 手动切到上一首（随机模式下回到洗牌队列上一首） |
| `jump` | `index: number` | 切换到当前播放列表中的指定索引并播放 |
| `seek` | `position: number` | 跳转到当前曲目的指定秒数（`>= 0`） |
| `setMode` | `mode: PlayMode` | 切换播放模式：`sequence` \| `list_loop` \| `single_loop` \| `shuffle` \| `single_once` |
| `setVolume` | `volume: number` | 设置音量（`0` ~ `100`） |
| `setMute` | `muted: boolean` | 设置静音开关 |
| `getState` | 无 | 主动拉取一次当前完整状态快照（单播返回，`reason: "sync"`） |
| `getCdStatus` | `device?: string`（可选） | 主动拉取一次当前光驱与光盘状态（单播返回 `cd_status`） |

示例：请求播放本地曲库列表并从第 2 首开始：

```json
{
  "action": "play",
  "requestId": "req-1",
  "playlist": [
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
  ],
  "index": 1
}
```

### 7.3 服务端推送消息

#### `sync_meta`（v2.0.0 建连同步版本号）

新客户端建立连接时紧随 `state` 单播下发，用于断线重连后判断是否需要兜底刷新：

```json
{
  "type": "sync_meta",
  "data": {
    "revision": 1
  }
}
```

#### 实时数据同步增量事件（v2.0.0）

所有 HTTP 写操作成功后，服务端会递增 `revision` 并向所有 `/ws` 及 `/ws/player` 客户端广播对应的增量事件：

| `type` | 触发场景 | `data` 结构 |
| --- | --- | --- |
| `music_created` | 上传新歌曲 | `MusicInfo` |
| `music_updated` | 修改歌曲元数据、上传/删除封面或歌词 | `MusicInfo` |
| `music_deleted` | 删除歌曲（同时对受影响歌单广播 `playlist_updated`） | `{ "hash": string }` |
| `playlist_created` | 创建歌单 | `PlaylistDetail` |
| `playlist_updated` | 修改歌单信息、增删/重排曲目、或曲目删除/换封面级联变更 | `PlaylistDetail` |
| `playlist_deleted` | 删除歌单 | `{ "id": string }` |
| `background_created` | 上传新背景图（去重复用时不触发） | `BackgroundInfo` |

#### `state`（完整状态快照）

```json
{
  "type": "state",
  "reason": "connect | play | track_change | status_change | mode_change | volume_change | sync",
  "data": {
    "status": "idle | playing | paused | stopped",
    "source": "library | cd | null",
    "mode": "sequence | list_loop | single_loop | shuffle | single_once",
    "playlist": ["<hash1>", "<hash2>"],
    "currentIndex": 0,
    "currentTrack": {
      "source": "library",
      "hash": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      "ext": "flac",
      "title": "夜曲",
      "artist": "周杰伦",
      "album": "十一月的萧邦",
      "duration": 226.5,
      "bitrate": 1411
    },
    "position": 12.34,
    "duration": 226.5,
    "volume": 100,
    "muted": false
  }
}
```

> 后续接入 CD 播放时，`source` 为 `"cd"`，`playlist` 为音轨号数组（如 `[1, 2, 3]`），`currentTrack` 为 `{ source: "cd", track, device?, discId?, title?, artist?, album?, duration }`。

#### `progress`（播放进度推送）

播放过程中按 `PROGRESS_INTERVAL_MS`（默认 `500ms`）节流推送，`seek` 后立即推送：

```json
{
  "type": "progress",
  "data": {
    "position": 12.84,
    "duration": 226.5
  }
}
```

#### `ack`（指令确认，仅当请求携带 `requestId` 时单播返回）

```json
{
  "type": "ack",
  "requestId": "req-1",
  "action": "play"
}
```

#### `error`（错误消息）

```json
{
  "type": "error",
  "requestId": "req-1",
  "message": "Music not found: <hash>"
}
```

#### `cd_status`（USB 光驱热插拔 / 光盘变更推送）

当 USB 光驱插入、拔出或光盘放入/弹出时广播给所有客户端（结构与 `GET /api/v1/cd` 相同）：

```json
{
  "type": "cd_status",
  "data": {
    "connected": true,
    "drives": [
      {
        "device": "/dev/sr0",
        "vendor": "ASUS",
        "model": "SDRW-08D2S-U",
        "transport": "usb",
        "hasDisc": true,
        "hasAudio": true,
        "audioTrackCount": 12
      }
    ],
    "activeDevice": "/dev/sr0",
    "hasDisc": true,
    "hasAudio": true,
    "discId": "xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "album": "十一月的萧邦",
    "artist": "周杰伦",
    "metadataSource": "musicbrainz",
    "tracks": []
  }
}
```

### 7.4 播放模式说明

| 模式值 | 名称 | 自然播完（EOF） | 手动 `next` / `prev` |
| --- | --- | --- | --- |
| `sequence` | 顺序播放 | 播放下一首；末尾曲目播完后进入 `stopped` | `next` 到末尾停止；`prev` 在开头重播首曲 |
| `list_loop` | 列表循环 | 播完末尾自动回绕到第 0 首 | 首尾循环切换 |
| `single_loop` | 单曲循环 | 自动重播当前曲目 | 手动切歌按列表首尾循环切换 |
| `shuffle` | 随机播放 | 按洗牌队列播放，每轮播完重新洗牌（多首时不连续重复） | 按洗牌队列前后切换 |
| `single_once` | 播完当前曲目停止 | 当前曲目播完后进入 `stopped` | 手动切歌按列表首尾循环切换 |

---

## 8. CD 光驱与光盘接口

### 8.1 获取光驱与光盘音轨状态

检测当前连接的 USB 光驱、光盘状态及音频音轨列表。未连接光驱时正常返回 `200 OK` 且 `connected: false`，不报错。

- **URL**：`GET /api/v1/cd`
- **Query 参数**：
  - `device`（可选）：指定光驱路径（如 `/dev/sr0`）；省略时默认取首个检测到的光驱（或 `CD_DEVICE`）。
  - `refresh`（可选，`true` / `1`）：强制重新探测光盘并重新查询在线元数据。

#### 响应（`200 OK`，无光驱）

```json
{
  "connected": false,
  "drives": [],
  "activeDevice": null,
  "hasDisc": false,
  "hasAudio": false,
  "discId": null,
  "tracks": []
}
```

#### 响应（`200 OK`，有音频 CD）

```json
{
  "connected": true,
  "drives": [
    {
      "device": "/dev/sr0",
      "vendor": "ASUS",
      "model": "SDRW-08D2S-U",
      "transport": "usb",
      "hasDisc": true,
      "hasAudio": true,
      "audioTrackCount": 2
    }
  ],
  "activeDevice": "/dev/sr0",
  "hasDisc": true,
  "hasAudio": true,
  "discId": "xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "album": "十一月的萧邦",
  "artist": "周杰伦",
  "metadataSource": "musicbrainz",
  "tracks": [
    {
      "source": "cd",
      "track": 1,
      "device": "/dev/sr0",
      "discId": "xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "title": "夜曲",
      "artist": "周杰伦",
      "album": "十一月的萧邦",
      "startTime": 0,
      "duration": 226.5
    }
  ]
}
```

---

### 8.2 弹出光盘

弹出指定（或默认首个）光驱的光盘。若当前正在播放该光驱，服务端会先停止播放再执行弹出。

- **URL**：`POST /api/v1/cd/eject`
- **请求体（可选 JSON）**：`{ "device": "/dev/sr0" }`
- **响应**：
  - `200 OK`：`{ "ejected": true, "device": "/dev/sr0" }`
  - `404 Not Found`：未检测到光驱或指定光驱不存在

---

### 8.2.1 手动保存 / 覆盖光盘元数据

将用户通过关键词搜索或手动编辑的光盘专辑、艺术家及音轨信息持久化到 SQLite（`cd_disc` / `cd_track`，按当前光盘 `discId` 绑定），并立即广播最新的 `cd_status`。下次插入同一张光盘时将自动命中该缓存。

- **URL**：`PUT /api/v1/cd/metadata`
- **请求体（JSON）**：`{ "device"?: "/dev/sr0", "album"?: "专辑名", "artist"?: "歌手", "metadataSource"?: "manual | musicbrainz_search", "tracks": [{ "track": 1, "title": "曲目名", "artist"?: "歌手" }] }`
- **响应**：`200 OK` 返回更新后的 `CdStatus`。

### 8.2.2 上传 / 删除光盘封面

复用 `<STORAGE_PATH>/cover/` 内容寻址存储与 `/static/cover/:fileName` 只读静态路由：
- `PUT /api/v1/cd/cover?ext=jpg&device=...`：以 `application/octet-stream` 上传当前光盘封面，返回更新后的 `CdStatus` 并广播。
- `DELETE /api/v1/cd/cover?device=...`：清除当前光盘封面（若无曲库或其他光盘引用则自动清理磁盘文件），返回更新后的 `CdStatus`。

---

### 8.3 CD 元数据解析与环境变量配置

服务端不进行外网元数据查询，读取音频 CD 时按以下优先级解析元数据：
1. **本地 SQLite 缓存**（`cd_disc` / `cd_track` 表，按 MusicBrainz `discId` 命中，由客户端通过 `PUT /api/v1/cd/metadata` 写入）
2. **CD-TEXT 降级**（本地未缓存时读取光盘自带 CD-TEXT，仍无则使用 `Track 1..N`，不写入数据库）

相关环境变量：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CD_DEVICE` | （自动检测） | 可选默认光驱设备路径（如 `/dev/sr0`） |
| `CD_WATCH` | `true` | 是否开启 `udevadm monitor` 监听 USB 光驱热插拔（设为 `false` 关闭） |

---

## 9. 背景图管理接口

背景图供客户端展示使用，服务端仅负责持久化存储与列表返回，客户端自行决定使用哪一张。

### 9.1 获取背景图列表

获取服务端已保存的全部背景图信息，按上传/修改时间倒序排列（最新在前）。

- **URL**：`GET /api/v1/background`
- **请求参数**：无

#### 响应（`200 OK`）

```json
[
  {
    "fileName": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.jpg",
    "hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "ext": "jpg",
    "size": 1048576,
    "createdAt": 1765558294000
  }
]
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `fileName` | `string` | 背景图文件名（位于 `<STORAGE_PATH>/background/` 目录，如 `<fileHash>.<ext>`） |
| `hash` | `string` | 图片内容 SHA-256 哈希（64 位小写十六进制） |
| `ext` | `string` | 图片扩展名（小写，不含 `.`） |
| `size` | `number` | 文件大小（字节） |
| `createdAt` | `number` | 文件创建/修改时间戳（毫秒） |

#### 调用示例

```bash
curl -s http://localhost:3000/api/v1/background
```

---

### 9.2 上传背景图

以原始二进制流上传背景图片，无需前端传 hash。服务端流式计算图片内容的 SHA-256，将其保存到 `<STORAGE_PATH>/background/<fileHash>.<ext>`。若相同内容与扩展名的背景图已存在，则直接复用已有文件并返回 `200 OK`。

- **URL**：`POST /api/v1/background`
- **请求头**：`Content-Type: application/octet-stream`
- **请求体**：背景图原始二进制流（不可为空）

#### Query 参数

| 参数 | 类型 | 必填 | 校验规则 | 说明 |
| --- | --- | --- | --- | --- |
| `ext` | `string` | 是 | 1~16 位字母数字（可带前导 `.`） | 图片扩展名，如 `jpg`、`png`、`webp` |

#### 响应

- **`201 Created`**：新背景图保存成功，返回 `BackgroundInfo` 对象
- **`200 OK`**：相同背景图已存在，复用已有文件并返回 `BackgroundInfo` 对象
- **`400 Bad Request`**：缺少 `ext`、`ext` 非法或上传流为空

#### 调用示例

```bash
curl -X POST \
  "http://localhost:3000/api/v1/background?ext=jpg" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @wallpaper.jpg
```

---

## 10. 歌单管理接口

歌单与音乐为多对多关系（同一首音乐可添加到多个歌单，同一歌单内自动去重），删除曲库音乐时自动级联从所有歌单移除。

- `GET /api/v1/playlists`：获取全部歌单摘要列表（含 `id`、`name`、`description?`、`trackCount`、`cover?`、`trackHashes`、`createdAt`、`updatedAt`）。
- `GET /api/v1/playlists/:id`：获取单个歌单详情（含按 `position` 排序的完整 `tracks: MusicInfo[]`）。
- `POST /api/v1/playlists`：创建歌单（JSON Body `{ "name": "收藏", "description": "可选简介" }`），返回 `201 Created`。
- `PATCH /api/v1/playlists/:id`：修改歌单名称或简介（JSON Body `{ "name"?, "description"?: string | null }`）。
- `DELETE /api/v1/playlists/:id`：删除歌单，返回 `{ "deleted": true, "id": "<id>" }`。
- `POST /api/v1/playlists/:id/tracks`：批量添加歌曲到歌单（JSON Body `{ "hashes": ["<hash1>", "<hash2>"] }`），返回更新后的歌单详情。
- `DELETE /api/v1/playlists/:id/tracks/:hash`：从歌单移除指定歌曲，返回更新后的歌单详情。
- `PUT /api/v1/playlists/:id/tracks/order`：重排歌单内歌曲顺序（JSON Body `{ "hashes": ["<hash2>", "<hash1>"] }`），返回更新后的歌单详情。
