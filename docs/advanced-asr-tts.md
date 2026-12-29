# 高级功能：自建转写与配音

这两项都是**可选**的。不填设置、不点测试，PageLens 仍然能读网页、问答、点选、管标签。视频总结和同声传译需要 ASR；朗读和配音需要 TTS。

不要把内网 IP、机器路径、账号写进仓库或截图。下面用占位地址。

## 语音转写（ASR）

设置 → 语音转写：

- 预设选 **自建 /v1/transcribe**
- `base_url` 填转写服务根地址，例如 `http://127.0.0.1:8002`（或你的 GPU 主机，不要提交真实地址）
- `model_name`、`api_key` 可空（模型在服务端已加载）
- 识别语言：自动 / 中文 / English

健康检查（浏览器或终端）：

```bash
curl -sS http://127.0.0.1:8002/health
```

期望大致为：`status=ok`，`model_loaded=true`。

上传音视频转写：

```bash
curl -sS -F "file=@/path/to/clip.wav" \
  -F "language=zh" \
  -F "vad_filter=true" \
  http://127.0.0.1:8002/v1/transcribe
```

扩展实际调用同一路径：`POST {base_url}/v1/transcribe`，字段 `file` + `language`（可选）+ `task=transcribe` + `vad_filter=true`。

成功时 JSON 含：

- `text`
- `language`
- `duration`
- `segments`: `{ start, end, text }[]`
- `srt`（扩展目前用 segments 生成时间轴，不强制用 srt）
- `elapsed_sec`

侧栏「一键总结」连本机 `http://127.0.0.1:18789`（`tools/media_helper.py` + yt-dlp + ffmpeg）下载完整音轨，按约 5 分钟一段 POST 这个接口，合并时间戳后保存全文。点总结时若服务未就绪，会经 Native Host 执行 `--ensure` 自动拉起；仍失败则给出 conda 命令，不会改为跟随播放录音。若本机服务已在跑仍提示未启动，到 `chrome://extensions` → PageLens → 网站设置，允许「本地网络」。

```bash
conda create -n pagelens-media -c conda-forge python=3.12 ffmpeg yt-dlp -y   # 只需一次
conda run -n pagelens-media python tools/media_helper.py --ensure
curl -sS http://127.0.0.1:18789/health
```

### 无字幕视频总结与媒体服务排查

中文视频或其他没有字幕 / 自动字幕的视频，总结时**不需要**配置 TTS，也不需要开启「同声传译」：只需配置 ASR（如 `language=zh` 或 `auto`），然后点击「一键总结」。

`yt-dlp` / `media_helper` 常见故障与恢复：

- **旧版或非本仓 `pagelens-media` 进程占用 `127.0.0.1:18789`**：检查 `http://127.0.0.1:18789/health` 的返回；若缺少 `frames` 能力（不含 `"frames": true`），请在当前仓库根目录重启（若占用方并非 `pagelens-media`，需先停止该进程）：

  ```bash
  conda run -n pagelens-media python tools/media_helper.py --restart
  ```

- **YouTube 登录 / 人机验证或 Cookie 读取失败**：在允许读取 Chrome Keychain / cookies 的终端传入浏览器 Cookie 重启，或改用导出的 Cookie 文件（两者同时设置时优先 `PAGELENS_COOKIES_FILE`）：

  ```bash
  PAGELENS_COOKIES_FROM_BROWSER=chrome conda run -n pagelens-media python tools/media_helper.py --restart
  # 或改用 Cookie 文件
  PAGELENS_COOKIES_FILE=/path/to/cookies.txt conda run -n pagelens-media python tools/media_helper.py --restart
  ```

  `/health` 的 `cookiesConfigured` 仅返回布尔值，不回显浏览器名、路径或 Cookie 内容。

装了 Native Host 时，再写成 `~/.cache/pagelens-docs` 下的 `original.vtt` / `transcript.md`，不写入 Obsidian 文稿文件夹。长文稿分段阅读后汇总，不截取开头代替全文。「同声传译」始终按声音约 5 秒一片走同一接口。两项可以同时运行，取消各自独立。

也兼容 Groq / OpenAI 形态：`POST {base_url}/audio/transcriptions`。按预设切换即可。

扩展**不会**调用服务端本机路径接口（`/v1/transcribe_path`）。那只适合 GPU 机器上的文件，不适合浏览器。

### 本地声音分析降噪与防卡顿调优

本地说话人与背景音乐分析（`tools/audio_analysis.py` + `tools/media_helper.py`）默认采用低占用后台策略，避免长视频分析时拖慢桌面交互或导致风扇持续满载：

- 设置 Apple Silicon MPS 显存高水位上限（默认 `PYTORCH_MPS_HIGH_WATERMARK_RATIO=0.35`）与低水位软阈值（默认 `PYTORCH_MPS_LOW_WATERMARK_RATIO=0.2`）；若外部已设置的 `PYTORCH_MPS_LOW_WATERMARK_RATIO` 高于 PageLens 的正数高水位值，则保留高水位不设置，交由 PyTorch 使用自身默认值。在说话人分离、AST 声音分类与 Demucs 背景分离各阶段结束后立即释放模型与 GPU 缓存
- AST 声音分类按块执行（默认每块 `32` 段），块间释放缓存并主动让出 GPU `25ms`；pyannote 在 MPS 下默认将批大小限制在 `8`
- 分析子进程默认降低 CPU 调度优先级（`nice=10`）并在 macOS 上启用低磁盘 I/O 优先级（`IOPOL_UTILITY`）
- 对极短的偶发音乐片段自动跳过 Demucs（`htdemucs`）背景分离：单段短于 `0.5s` 或符合条件的含音乐语音累计短于 `5.0s` 时不加载分离模型

按需调整时，在重启媒体服务（`tools/media_helper.py --restart`）前传入以下环境变量即可生效：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PAGELENS_AUDIO_DEVICE` | `auto` | 推理设备，默认按 `cuda` → `mps` → `cpu` 自动选择；设为 `cpu` 可进入静音 / 低发热模式 |
| `PAGELENS_ANALYSIS_THREADS` | `2` | 设置 PyTorch CPU 算子线程数，并为原生线程池提供默认值。显式设置的 `OMP_NUM_THREADS`、`MKL_NUM_THREADS`、`OPENBLAS_NUM_THREADS`、`NUMEXPR_NUM_THREADS` 和 `VECLIB_MAXIMUM_THREADS` 各自优先 |
| `PAGELENS_MPS_HIGH_WATERMARK_RATIO` / `PAGELENS_MPS_LOW_WATERMARK_RATIO` | `0.35` / `0.2` | MPS 显存高水位上限 / 低水位软阈值（映射为 `PYTORCH_MPS_*`，不覆盖已显式设置的 PyTorch 变量；若继承的 `PYTORCH_MPS_LOW_WATERMARK_RATIO` 高于正数高水位值，则保留高水位不设置，交由 PyTorch 使用自身默认值） |
| `PAGELENS_GPU_YIELD_MS` | `25` | GPU 分块间释放缓存后的让出休眠毫秒数（`0` 关闭，上限 `1000`） |
| `PAGELENS_CLASSIFY_CHUNK_SIZE` | `32` | AST 声音分类单次分块处理的片段数上限 |
| `PAGELENS_DIARIZATION_BATCH_SIZE` | MPS 默认 `8` | 限制 pyannote 分割与声纹嵌入批大小上限（非 MPS 保持模型默认） |
| `PAGELENS_ANALYSIS_NICE` | `10` | 进程 `nice` 降权值（`0`–`19`，`0` 关闭；macOS 非 `0` 时同时降磁盘 I/O 优先级） |
| `PAGELENS_ENABLE_DEMUCS` | `auto` | 背景分离策略：`auto` 按时长阈值自动跳过；`0` 关闭分离；`force` 对所有 `music >= min_score` 的语音段强制执行 |
| `PAGELENS_DEMUCS_MIN_SCORE` | `0.15` | 语音段触发 Demucs 分离的最低音乐分数阈值（`0.0`–`1.0`） |
| `PAGELENS_DEMUCS_MIN_SPAN_SECONDS` | `0.5` | `auto` 模式下单个含音乐语音段的最短时长（秒） |
| `PAGELENS_DEMUCS_MIN_SECONDS` | `5.0` | `auto` 模式下符合条件的含音乐语音段总时长阈值（秒） |

极致静音 / 低占用模式：

```bash
# 纯 CPU 运行并关闭 Demucs 背景分离
PAGELENS_AUDIO_DEVICE=cpu PAGELENS_ENABLE_DEMUCS=0 conda run -n pagelens-media python tools/media_helper.py --restart
```

## 配音（Index-TTS 2.5 / OpenAI /v1）

设置 → 配音（高级，可选）：

- 预设 **Index-TTS 2.5（OpenAI /v1）**；`base_url` 占位 `http://127.0.0.1:8022/v1`；模型名 `IndexTTS-2.5`
- 可选：默认音色名 `voice`（服务端已上传的音色）、API Key
- **测试连接**：`GET /v1/models`，不占 GPU
- **上传音色**：`POST /v1/audio/voices`，multipart 字段 `audio_sample`、`consent`、`name`、`speaker_description`
- **合成**：`POST /v1/audio/speech`，JSON：`model`、`input`、`voice`、`response_format: "wav"`、`speed`、`extra_params: { lang, text_normalization: true }`
- **语速 `speed` 与 Gradio 的 `duration_factor` 相反**：`speed > 1` 更快，`< 1` 更慢（通用 OpenAI `/v1` 输入范围 0.25–4，但 IndexTTS 2.5 服务端原生只校验 `0.5–2.0`）。显式设置的 `speed` 优先；未设置时由 `duration_factor` 换算（`speed = 1 / duration_factor`）
- **配音并发 `tts.concurrency`**：配音并发数，范围 1–4。OpenAI `/v1` 默认 2，Gradio 及其他接口默认 1。并发数不参与缓存键计算，调整不会使已有配音缓存失效。IndexTTS-2.5 推荐 2 路以兼顾吞吐与稳定性。切换预设会清掉已保存的并发数，改用新协议的默认值
- **参考音缓存**：每个说话人的参考音只上传一次（按参考 blob 缓存音色名）；服务端重启丢失音色（400/404）时自动重新上传一次（重试保留该行的 `emo_audio` / `emo_alpha`）。填了默认 `voice` 且没有参考音时，直接用该音色名
- **逐句情绪参考音**：实时同传为某句提供情绪参考音（`emotionBlob`）时，`POST /v1/audio/speech` 在 `extra_params` 中附带 `emo_audio`（`data:audio/wav;base64,...`）和 `emo_alpha`（默认 `0.8`，与 Gradio 情绪参考音频权重一致）
  - 说话人音色仍只经 `POST /v1/audio/voices` 上传一次并跨句复用；逐句情绪参考音随 `/v1/audio/speech` 内联发送，**不会**上传到 `/v1/audio/voices`，不污染服务端音色列表
  - 没有逐句情绪参考音（空、`null` 或大小为 0）时，不发送 `emo_audio` / `emo_alpha`，服务端沿用同一说话人的情绪缓存
- Gradio 的 `/gen_single` 仍然支持，两种预设并存：切换预设后表单字段随协议变化，Gradio 模式仍显示 `duration_factor`

## 配音（Index-TTS 2.5 / Gradio）

设置 → 配音（高级，可选）：

- 预设 **Index-TTS 2.5（Gradio）**
- `base_url` 例如 `http://127.0.0.1:7860`
- 语言：`ZH` / `EN` / `JA` / `AR` / `ES`
- `duration_factor` 默认 `1.0`
- **参考音色**：上传 3–10 秒 wav，或点 **从当前视频截取音色**（约 7 秒）。只存在本机 IndexedDB。这份参考音供「试听一句」和朗读工具使用；同传默认改用当前分段的原音，不写入或覆盖这份参考音。

Index-TTS 2.5 的 `/gen_single` 共 26 个参数。扩展固定：

- `emo_control_method` = `Same as the voice reference`（与音色参考音频相同，保证克隆同一把声音）
- `prompt` = 参考 wav
- `text` + `lang_choice`（默认 `ZH`）

不是对口型。多人、音乐底、DRM 页效果会差。同传时会关掉原片扬声器，只留中文配音；点「停止同传」后恢复。

翻译上下文默认 `sentence`：按语义句合并翻译，含未标注说话人的字幕合并与跨窗口整句保护。需要逐条字幕时改为 `cue`。

`playbackMode` 可在两种播放方式间切换：`sync` 跟随时间轴，偏短句微调至最低 0.90x 减少静音空档；`stream` 无间隔连续播报。

「测试连接」只打 `GET {base_url}/gradio_api/info`，确认有 `/gen_single`，不占 GPU。

「试听一句」：`/gradio_api/upload` → `POST /gradio_api/call/gen_single` → 拉回 wav 播放。

Agent 工具 `tts_speak`：用户明确要求朗读短句时才用，最多 500 字。不会自动给整段视频配音。

浏览器也可直接打开 `{base_url}` 看 Gradio 界面。

## 还没接

- 翻译服务（例如独立 MiniCPM 端口）：同传和总结都用文本模型自己译，不接独立翻译端口
- 离线成片、对口型时间轴

**同声传译**：始终在当前观看页进行，不新开后台标签。始终按声音约 5 秒一段走 ASR，不读取站点字幕。配了 TTS 时用该段录音当临时参考。临时参考不写 IndexedDB、不复用全局上传缓存。截取失败才退回设置里的参考音。过短、含噪声或多人混说的参考会影响音色。这不是逐字对口型。

## 不配时的行为

| 功能 | 未配置 ASR | 未配置 TTS |
|---|---|---|
| 读页 / 问答 / 点击 | 正常 | 正常 |
| 「一键总结」 | 请到设置填转写地址，并启动本机媒体服务 | 无关 |
| 「同声传译」 | 请到设置填转写地址 | 仍出中文字幕，没有中文配音 |
| `tts_speak` / 试听 | 无关 | 提示未配置，不报崩 |
