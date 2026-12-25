# dsh-video-gen

DeepSeek Harness（DSH）插件：在对话里用文字提示生成 AI 短视频。调用 OpenKodo 的 `/v1/videos` 接口（Text-to-Video），等待完成后把 MP4 下载到本机。

## 安装

在 DSH 里用插件管理器安装这个目录（本地目录会以 `link:` 方式装进 profile）：

```
plugin_manager install_bundle target=/path/to/dsh-video-gen
```

或者手动：把目录放进 `~/.dsh/profiles/desktop/node_modules/`（或 `link:` 进 `package.json`），在 profile 的 `bundles` 里加上 `@local/dsh-video-gen`。

安装/链接后无需重启即可生效（插件行会立即进入 active 状态）。

## 提供的工具

`generate_video`

| 参数 | 说明 |
|---|---|
| `prompt`（必填） | 画面描述：主体、动作、环境、运镜、光线、风格 |
| `model` | 模型 id，默认 `MiniMax-H3`；另有 `MiniMax-H3-Highspeed`、`MiniMax-H3-Max`、`kling-3.0`、`kling-3.0-turbo`、`happyhorse-1.1-t2v`、`viduq3`、`viduq3-pro`、`viduq3-turbo`、`wan3.0-video`、`wan3.0-video-prime` 等 |
| `seconds` | 时长（秒），默认 5；多数模型支持 5 / 10 |
| `resolution` | 分辨率：MiniMax-H3 支持 `768P`、`2K`（默认 `768P`；`720p` 会被拒绝） |
| `name` | 可选输出文件名（不带路径） |

流程：POST `/v1/videos` → 轮询 `GET /v1/videos/{id}` → `GET /v1/videos/{id}/content` → 保存 MP4 → 返回文件绝对路径。

注意：MiniMax-H3 经 OpenKodo 输出的是 16:9 横屏（`aspect_ratio` 参数实测被 OpenKodo 忽略），要竖屏 9:16 请在剪映里裁切或换其他模型验证。

## 配置（cordis.patch.yml）

- `apiBase`：默认 `https://api.openkodo.ai`
- `credentialName`：默认 `OPENKODO_API_KEY`（DSH 凭据库优先，环境变量兜底）
- `defaultModel`：默认 `MiniMax-H3`
- `outputDir`：默认 `~/Movies/DSH生成视频`
- `pollIntervalMs` / `pollTimeoutMs`：默认 5000ms / 900000ms

## 实现备注

- 动态 import `@deepseek-ai/dsh-tools` 拿到 `defineTool`。注意：以 `link:` 方式安装的本地 bundle 不在 DSH 的模块解析层内，裸包名可能解析失败，所以代码会依次尝试：
  1. `@deepseek-ai/dsh-tools`
  2. `DSH_TOOLS_PATH` 环境变量
  3. 从 `process.argv` 找到 DSH 的 `app.asar/dsh` 路径，直接 import 安装里的 `node_modules/@deepseek-ai/dsh-tools/lib/index.js`
- 关键代码在 `index.js`：`loadDefineTool()` / `generateVideo()` / `apply()`。
- 图标 `icon.svg`、元数据 `locale/en.json`、`locale/zh.json`、详情图 `docs/DETAIL*.md` + `docs/preview.svg`。

## 注意

- 计费：OpenKodo 按输出秒数从钱包扣费，任务被接受时扣费，失败自动退回。
- 仅支持文生视频；`i2v` / `r2v` 模型需要参考图，本工具未支持。
- 工具输出是文本块（DSH 暂无视频附件块），返回本地 MP4 绝对路径；可在回复里给出路径或调用 `present` 交付。
- 聊天模型不要选视频模型（会报 `model_kind_mismatch`）。
