# 言墨 · Yanmo

**言语之间，自有笔墨。**

言墨是一款**支持中文、英文和中英混说的语音输入法**，适用于 Apple Silicon Mac。按 **FN** 开始说话，再按一次结束。言墨默认通过本机独立的 `AcpmRuntime`（`acpm-desktop`）服务执行语音识别（`qwen3-asr` / CPU VAD）与本地文字处理（`yanmo-correct-4b-cot`），也可按需切换为远程局域网 AcpmRuntime 或兼容 OpenAI 的在线 API，再将结果粘贴到当前输入框。

> Yanmo supports Chinese, English, and mixed Chinese–English dictation on Apple Silicon Macs. Press **FN** to start and stop recording. By default, speech recognition, VAD, and text polishing/translation run locally via AcpmRuntime (`acpm-desktop`), with optional remote AcpmRuntime or OpenAI-compatible online API overrides.

本仓库另含 [Android 输入法](android/README.md)，支持 CyIME 九键和 26 键。长按空格说话，松手后由本地语音 SDK 识别，再按用户配置整理上屏。

![主窗口](docs/design/main-window-v2.png)

## 快速上手与安装

言墨本体轻量化，不内置推理引擎或模型权重；本地推理分别由对应平台的 `acpm` 运行时提供，按下方平台步骤几分钟即可配好。

### Mac 桌面端（Apple Silicon）

> 系统要求：言墨本体需 Apple Silicon + macOS 14+；在本机运行 `AcpmRuntime` 需 Apple Silicon + macOS 15+（macOS 14 或不想本机跑模型，可直接看本节末尾的远程 / 在线 API 方式）。

1. **安装并启动 ACPM Desktop（`AcpmRuntime`）**
   - 前往 [acpm-desktop Releases](https://github.com/Happenmass/acpm-desktop/releases/latest) 下载最新 Mac 安装包（`.dmg` / `.zip`），将 `AcpmRuntime.app` 拖入「应用程序」并打开。
   - `AcpmRuntime` 启动后图标常驻在顶部**菜单栏**（默认不在程序坞显示），建议保持运行并可在其设置中开启登录自启。

2. **在 `AcpmRuntime` 中安装模型**
   - 点击菜单栏 `AcpmRuntime` 图标打开控制台，进入**「模型」**页按需下载（CPU 语音活动检测 `speech-vad-pyannote` 已随应用内置，开箱即用，无需手动安装）：

   | 模型 ID | 用途 | 推荐程度 | 说明与建议内存 |
   | --- | --- | --- | --- |
   | `qwen3-asr-1.7b` 或 `qwen3-asr-0.6b` | 语音识别（流式听写） | **必装（二选一）** | 言墨默认选中 `1.7b`（高精度，推荐 24 GB+ 统一内存）；`0.6b` 轻量省内存（适合 16 GB 机型），改装后在言墨引导页或设置中切换下拉项即可 |
   | `yanmo-correct-4b-cot`（或 `9b-cot`） | 本地自然整理与翻译 | **强烈推荐** | `4b` 约占 5 GB 统一内存（16 GB+ 推荐）；`9b` 适合 24 GB+；不装则直接写入识别原文，或改用在线文字 API |
   | `sensevoice-small` | 中/英文双路复核（CPU ONNX） | 可选增强 | 约 230 MB、不占 GPU 显存，安装后 1.0.7+ 自动启用复核 |

   > 提示：若已用 Hugging Face CLI 将上述权重拉取到默认缓存目录（`~/.cache/huggingface/hub/`），启动 `AcpmRuntime` 会自动识别就绪，无需重复下载。

3. **安装并打开言墨**
   - 从 [GitHub Releases](https://github.com/Happenmass/Yanmo/releases/latest)（或[下载页](https://happenmass.github.io/Yanmo/)）下载 `Yanmo-1.0.11-mac-arm64.zip`，解压后把 `言墨.app` 拖入「应用程序」并打开。从 0.4.5 或更早版本升级时，请完整退出旧版，再替换整个应用。
   - 言墨默认通过 `~/Library/Application Support/acpm-desktop/runtime.json` 同机自动发现 `AcpmRuntime`，无需手填地址和密钥；若刚下载完模型，在引导页点击**「重新检测」**即可显示就绪。

4. **授予权限并开始听写**
   - 按首次引导提示，在「系统设置 → 隐私与安全性 → 辅助功能」中允许 `言墨.app`，并在首次录音时允许麦克风权限。
   - 在任意输入框按 **FN** 开始说话、再按一次结束即可落字（**FN + Shift** 口述翻译，**FN + 空格**划词翻译，**Esc** 取消）。

- **不想在本机运行模型？** 打开言墨后在首次引导页点「跳过引导」，进入设置二选一：
  - **连接局域网 / 远程 AcpmRuntime**：在「设置 → AcpmRuntime 服务」切换为「局域网 / 远程地址」，填写另一台 Mac 的地址（默认 `http://acpm.local:18790`）与 Bearer Token（在宿主 Mac 的 `AcpmRuntime` 菜单栏右键按住 `⌥` 点击复制 `⌥⌘C`，或在设置 `⌘,` 复制）。
  - **使用在线 API**：在「设置 → API 服务」为语音识别或文字处理单独开启兼容 OpenAI 的在线接口。

### Android 输入法（ARM64）

> 系统要求：Android 9+、`arm64-v8a`；本地端侧听写依赖高通骁龙 NPU（已验证 SM8650 / SM8750 / SM8850 / SM8950 / SM8975，详见 [Qwen3-ASR 安卓 NPU 模型说明](docs/qwen3-asr-qnn-downloads.md)）。

1. **安装言墨 Android**
   - 前往 [android-v1.15.94-yanmo.27](https://github.com/Happenmass/Yanmo/releases/tag/android-v1.15.94-yanmo.27)（或 [GitHub Releases](https://github.com/Happenmass/Yanmo/releases) 最新 `android-v*` 版本）下载 `arm64-v8a` 正式签名 APK 并安装。

2. **安装并配置 ACPM 安卓版（AI SDK）**
   - 前往 [acpm Releases](https://github.com/Happenmass/acpm/releases/latest) 下载**与言墨同发布签名**的 `acpm` Android AI SDK APK（建议 `v0.1.3+`）并安装。
   - 打开 AI SDK 控制台进入**「模型（Models）」**页，应用会自动识别手机骁龙芯片并推荐适配包，直接从魔搭 ModelScope 或 Hugging Face 在线下载 **Qwen3-ASR 0.6B**（约 0.97 GB，速度更快）或 **1.7B**（约 2.40 GB，精度更高）并自动校验。
   - **开启关联启动（建议）**：部分系统（如荣耀等）在后台回收 AI SDK 进程后会拦截听写服务绑定，请在系统**「设置 → 应用启动管理 → AI SDK」**中改为手动管理并勾选**「允许关联启动」**。

3. **启用键盘并授予麦克风权限**
   - 打开「言墨」，在**「设置 → 语音输入」**中启用并选用**「言墨键盘」**，同时授予**麦克风权限**。
   - 切到任意输入框，**长按空格**开始说话、松手即可通过本机高通 NPU 听写上屏（上滑取消；短按空格正常选词打字）。

4. **按需开启自然整理与跨设备同步（可选）**
   - **自然整理**：未配置时直接上屏识别原文；如需自动整理口语与 10 秒纠词学习，在**「设置 → 文字整理与纠正 → 文字 API」**填入兼容 OpenAI 的 **HTTPS** 服务根地址（如 `https://api.deepseek.com/v1`）、模型 ID 与 API Key，并打开「自然整理」。
   - **Mac ↔ Android 端到端加密同步**：在同一局域网内保持 Mac 版 `AcpmRuntime`（[acpm-desktop](https://github.com/Happenmass/acpm-desktop)）运行，在言墨**「设置 → 跨设备同步 → 个人同步空间」**扫码配对即可通过 mDNS / NSD 自动发现并同步文稿、附件与词库。

更多键盘布局、听写诊断与源码构建说明见 [言墨 Android 说明](android/README.md)。

### 更新与签名校验

从 0.4.6 起（Android 从 `yanmo.19` 起），可在「设置 → 软件更新」或言墨菜单中检查更新。确认后，言墨会下载并校验 GitHub 安装包（Mac 校验证书与 SHA-256，Android 校验 SHA-256 与同发布签名），完整退出后替换或调起系统安装器完成更新。Mac 正式版与原生录音桥接均使用团队 ID `299DDXTQH5` 的 Developer ID Application 身份签名，安装包的 SHA-256 见对应版本的 GitHub Release；Android 端言墨与 `acpm` AI SDK 需保持同一发布签名以允许跨应用调用本地语音服务。

## 主要功能

- **1.0.11 Mac 流式切段防死锁与更新检查加固**：修复本机推理高负载下 `startAsrStream` / `finishAsrStream` 慢于切段导致的预览排空死锁与跨段串块问题，补齐慢流取消防远端会话泄漏、结束阶段分块异常自动回退无损 WAV 及队列超限保护；同步加固 Mac 应用内更新检查，过滤非 Mac Release 标签并稳定定位最新桌面版本。
- **1.0.10 双端全量词库稀疏音近召回与提示词对齐（Mac 与 Android `yanmo.27`）**：Mac 与 Android 端接入基于共享 `engine/pinyin-map.json` 的本地拼音模糊匹配、多音字、别名与英文切分/近似拼写召回（`PhoneticMatcher`），突破 ASR 64 词上限，仅在命中（Top 1–5 词）时向 `AUDIO_CONTEXT.lexicon_candidates` 注入候选，未命中零开销并完整复用 `polish_prefill` 前缀缓存；同步对齐 `engine/polish.txt` 训练提示词，并新增跨端契约 `contracts/phonetic-recall-cases.json`。
- **1.0.9 双端基础音频预处理升级（Mac 与 Android `yanmo.26`）**：Mac 端实时录音、音频导入与 FLAC 归档全面统一为等权多声道混音、16 kHz 31-tap 抗混叠重采样与二阶 80 Hz Butterworth 高通滤波（含非有限样本防毒、实时回调零分配与多帧切段预览连续性加固）；Android 端听写全路径同步接入 80 Hz 高通滤波；三端接入共享契约 `contracts/audio-preprocess-params.json`。
- **1.0.8 Mac 内置只读 MCP 服务与 yanmo-history Skill**：在「设置 → Agent 接入」新增默认关闭的本机只读 MCP 服务（`127.0.0.1` Streamable HTTP 与 `YanmoBridge --mcp` stdio 代理），提供 7 个只读历史/活动/词库/截屏工具，支持 SQLite v6 + FTS5 trigram / 词库别名扩展检索、按需 ImageIO 截屏缩放裁剪与跨端加密截屏拉取、应用黑名单 SQL 级硬过滤，以及内置 `yanmo-history` Skill 一键安装与自定义修改保护。
- **1.0.7 Mac SenseVoice 中/英文双路复核与口述延迟优化**：当 `AcpmRuntime` 已安装非流式 CPU ONNX `sensevoice-small` 且主路检测为中文或英文时，自动补充第二路 `SenseVoice Small` 复核候选（流式预览定稿按需取回缓存录音复核，失败或非中英文安全降级）；同步落地 16 kHz 抗混叠重采样、录音起止/归档/截屏与剪贴板恢复异步化、录音期间润色 KV 前缀预热，以及 25 秒 `Enter` / `Command+Enter` 与文稿编辑防抖纠词学习。
- **1.0.6 双端词库展示按录入时间倒序（Mac 与 Android `yanmo.25`）**：Mac 与 Android 端「词库」页面词条列表改为按录入时间倒序排列（最新录入排在最前），同时保持本地存储顺序、跨端同步元信息与 ASR 热词按命中频次及最近命中排序策略不变。
- **1.0.5 全端架构收敛、跨端契约与 Android 6 组热词协同（Mac 与 Android `yanmo.24`）**：双端统一至 `main` 主线，三端（Desktop TS / Swift / Android）接入共享 `contracts/`；桌面端完成 SQLite 实体级原子写、会话/推理分层解耦、强类型分窗 IPC 推流与防抖草稿/状态序号保护；Android 端全面放开全部 6 个规范分组的词库管理、按组去重、跨端同步与运行时 ASR 热词／纠词学习作用域，并双端同步加固墓碑分裂预防与事务前校验。
- **1.0.4 双端按应用自动风格路由与模型感知指令（Mac 与 Android `yanmo.22`）**：双端默认整理风格设为「按应用自动」——聊天应用自动路由至「即时消息」，文档应用路由至「文档段落」，其余应用使用「自然整理」，手动固定风格可全局覆盖；保持 `engine/polish.txt` 冻结不变，按模型是否为言墨专项微调（`yanmo-correct-*`）自动匹配训练短指令或通用模型扩写规则（`style-v12` 已发布 HF / ModelScope）。
- **1.0.3 双端流式 ASR 收尾防漏修复（Mac 与 Android `yanmo.21`）**：Mac 端统一在单一串行发射队列完成段与流式分块排序并在停止录音时排空等待，修复松手后提前拦截在途分块及等待会话就绪时清空尾段缓冲导致末尾漏字/错字的问题；Android 端同步排空 `AudioRecord` 尾音缓冲、将末尾分块并入 `stream/finish` 并在空结果时自动回退完整段 WAV 识别。
- **1.0.2 双端热词边界与纠词门控对齐（Mac 与 Android `yanmo.20`）**：Mac 与 Android 端统一将词库仅用于语音识别（ASR）热词提示，不再传入后处理文字模型；Mac 端纠词自动学习进一步收紧为同应用 PID 与文本实质修改门控，避免无修改直接发送误触发提取。
- **1.0.1 实时流式 ASR 与无感收尾（Mac 与 Android）**：Mac 与 Android 端均支持热词与光标上下文直传的实时流式识别预览（已确认文本 + 临时候选态）、`stream/finish` 直接复用与松手合并直入「整理中」；Android 端新增「设置 → 软件更新」自动检查与校验升级。
- **1.0.0 架构解耦**：推理引擎与模型权重管理统一交由外部 `AcpmRuntime`（`acpm-desktop`），Mac 安装包体积大幅缩减，应用包内只包含 Electron 与 Swift 原生系统桥接。
- **自适应半流式 VAD + 链式上下文分段识别（Mac 与 Android 行为一致）**：采用零丢帧连续切分与非对称低底噪追踪（`< 2.5s → 1200ms`、`2.5–15s → 800ms`、`>= 15s → 400ms`、`24s` 单段上限，录音结束自动无条件收尾），前段转写自动串联为后续段上下文。关闭自然整理时，每识别完一段立即写入当前输入框；开启自然整理或语音翻译时，浮层 / 听写条实时展示最新转写并在结束时整段一次润色写入。
- **端到端加密跨设备同步（Mac ↔ Android）**：基于 `AcpmRuntime` 盲密文仓与 X25519 / Ed25519 / HLC 协议，支持二维码扫码配对、24 词恢复码还原、局域网 mDNS / NSD 自动发现、文稿与加密录音 / 截屏附件秒传与按需拉取、词库增量合并与删除墓碑传播，以及稀疏节能同步策略（默认累积 10 条本地变更或每日 22:00 定时全量同步，并在输入活跃期自动避让）。

- **中英文输入**按口述语言输出。中英混说时，目标是保留句中的中英文片段。若要将口述内容转成指定语言，使用口述翻译。
- 默认 **FN** 开始或结束语音输入，**FN + Shift** 口述翻译，**FN + 空格**划词翻译，**Esc** 取消。支持自定义多组快捷键和左右纯修饰键。纯修饰键组合全部松开时触发，参与打字或鼠标组合时不触发。更新默认值时保留已保存的自定义配置，设置中可逐项恢复默认。
- 静音的 200×36 pt 黑墨浮层，显示真实音量、计时、取消、完成及半流式实时预览；不抢走原输入框焦点。
- 默认通过 AcpmRuntime 执行可选 CPU VAD 预检（`speech-vad-pyannote`）与语音识别（`qwen3-asr-1.7b` / `qwen3-asr-0.6b`）。启用自动整理且文字处理可用（AcpmRuntime 本地文字模型或在线文字 API）时，结合可用上下文生成正文；关闭自动整理或文字处理不可用时，直接写入识别原文。自动整理可选自然整理、保留原话、即时消息或文档段落风格。
- 口述翻译直接执行识别 → 翻译 → 写入；划词翻译在可拖动的独立宣纸窗口显示，按普通窗口层级切换，不替换选区、不保存历史。
- 两种翻译分别保存目标语言和快捷键，支持英语、简体中文、日语、德语。
- Markdown 译文排版／源码、代码着色和代码复制；围栏代码与行内代码由程序保护，不执行 HTML 或加载远程图片。
- 统计首页、20 周落笔日历、文稿搜索／编辑／复制／导出、个人词库及误识别纠正。ASR 优先使用当前应用组和全局高频词，每次最多 64 词。[评测与分组规则](docs/qwen-hotword-capacity-2026-11-17.md)
- 导入 5 分钟以内的音频、麦克风选择、历史保留周期和登录启动。关闭主窗口后隐藏程序坞图标，仅保留菜单栏及快捷键；菜单栏图标左键打开主窗口，右键打开菜单，重新打开窗口时按偏好恢复程序坞图标。
- 录音与输入框可读性分离；可读正文只作上下文，读取失败仍正常录音。
- 正文生成后向当时前台应用的当前焦点粘贴一次，允许途中切换应用、窗口和光标。开启历史记录时保存文稿。导入音频的结果只在文稿页显示。
- 录音开始时向 AcpmRuntime 发送轻量模型与前缀缓存预热请求（`POST /v1/models/prewarm`），模型下载、加载与内存驻留策略统一由 AcpmRuntime 管理。

Electron 与 Swift 系统桥接均随应用包交付，不再内置 Python 推理运行时或模型权重。

## 模块图

桌面端采用 Electron + React，通过 Swift 系统桥接处理快捷键、录音、FLAC 归档、选区和跨应用写入。Electron 主进程直接构建提示词并调度外部 AcpmRuntime 或用户显式开启的在线 API。[查看当前完整模块图与源码入口](docs/architecture/current-modules.md) · [Mac 实现与验证](docs/electron-mac-2026-10-21.md)

```mermaid
flowchart TB
    subgraph UI["① 界面层 · Electron Renderer（React）"]
        Views["主窗口 · 录音浮层 · 划词翻译窗"]
    end

    subgraph APP["② 应用层 · Electron 主进程"]
        IPC["IPC 网关 · main.ts · 窗口 / 菜单栏 / 更新"]
        Ctl["任务控制器 · controller.ts · 状态机 / 取消 / 交付 / 纠词学习"]
        Infer["推理编排 · inference.ts / acpm.ts / prompts.ts · 提示词与调度"]
        Store[("LibraryStore · 设置 / 文稿 / 词库 / 用量")]
        Keys[("密钥 · safeStorage 加密")]
        BridgeClient["进程客户端 · processes.ts · NativeBridge"]
    end

    subgraph OS["③ 系统桥接 · Swift YanmoBridge"]
        Hot["快捷键 · 权限 · 设备"]
        Rec["实时录音 · 内存 WAV / 导入 / FLAC 归档"]
        AX["辅助功能 · 上下文 / 选区 / 粘贴 / 纠词观察"]
    end

    Acpm["AcpmRuntime · acpmd（本机自动发现 / 局域网）<br/>VAD · ASR · LLM（含 prompt_cache_key）"]
    OnlineASR["可选语音识别 API（OpenAI 兼容）"]
    OnlineText["可选文字处理 API（OpenAI 兼容）"]

    Views <-->|"preload · yanmo:action / yanmo:state"| IPC
    IPC --> Ctl
    Ctl <--> Store
    Keys -.->|"请求时注入"| Ctl
    Ctl --> BridgeClient
    Ctl --> Infer
    Infer --> Store
    BridgeClient <-->|"stdin / stdout 逐行 JSON"| OS
    Infer -->|"Bearer HTTP · X-AI-Priority: interactive"| Acpm
    Infer -. "显式启用在线 ASR 时" .-> OnlineASR
    Infer -. "显式启用在线文字时" .-> OnlineText
```

界面只经 preload 调用主进程；应用层分别调用系统桥接与推理服务。文稿、压缩录音（由 `YanmoBridge` 转为 16 kHz 单声道 FLAC）及 LLM 用量由主进程统一提交 SQLite，跨应用写入由系统桥接完成。

## 构建与启动

使用环境：Apple Silicon、macOS 14+；构建需要 Node.js 24、npm、Xcode Command Line Tools。当前实测环境为 macOS 26.6.2 / arm64。

```bash
npm ci
npm run build
npm start
```

构建应用包：

```bash
npm run package:mac
open dist-electron/mac-arm64/言墨.app
```

本机开发包递增构建：`npm run package:mac:local -- <序号>`，产物位于 `dist-local/<基础版本>+local.<序号>/mac-arm64/`。应用包内不再携带 Python 运行时或模型权重。

## 权限与使用

首次录音由 macOS 请求麦克风权限。FN、纯修饰键与跨应用写入需要在「系统设置 → 隐私与安全性 → 辅助功能」中允许当前的言墨应用；设置页提供权限入口与重新检查。

按快捷键开始录音，正文生成后粘贴到当时的当前输入位置；期间可以切换应用、窗口、聊天或光标。输入框不可读时仍正常录音，只是不提供其正文作为上下文。结果同时保留为文稿；导入音频仅生成文稿。

划词翻译一次支持 4000 字以内的可复制文本。优先读取复制提供的 HTML 并转换为 Markdown，随后恢复剪贴板；无有效选区时不使用旧剪贴板。关闭译文窗口会清除本次原文与译文。

## 隐私、缓存与迁移

- 本机默认通过 `~/Library/Application Support/acpm-desktop/runtime.json` 发现运行中的 `AcpmRuntime`（验证 `pid` 存活后使用 `http_base_url` 与随机 `token`）。
- 仅在用户显式切换为「局域网 / 远程地址」或开启「API 服务」中的在线能力时，才向外部地址发送音频或文本；所有远程 Token 与在线 API Key 均通过 macOS Keychain（`safeStorage`）加密保存，Renderer 不接触密钥或音频文件路径。
- Electron 数据在 `~/Library/Application Support/Yanmo/electron/`；文件权限为 600，目录为 700，原子保存。
- SQLite `yanmo.db` 是文稿、压缩录音、截屏、词库和设置的唯一来源。旧版 OGG/Opus 与新版 FLAC 历史录音均可播放。
- 点击「落笔日历」的日期可查看文字模型用量和各应用发送字数。
- 测试可用 `YANMO_DATA_DIR` 指定隔离数据目录，用 `YANMO_ACPM_DATA_DIR` 指定隔离的 AcpmRuntime 发现目录。
- 开启“在本机保存新文稿”时，识别后的录音由 `YanmoBridge` 压缩为 16 kHz FLAC，随文稿保留；删除文稿或保留期清理同时删除其录音。
- 自然整理使用 [polish.txt](engine/polish.txt)，程序原样采用模型返回的正文。遇到空输出、截断、取消或运行失败时，已取得的识别原文可用于重试。

## 开发与验证

```bash
npm test
npm run typecheck
swift run YanmoChecks
swift run YanmoInputChecks
swift run YanmoShortcutChecks
swift run YanmoBridgeInputChecks
npm run test:desktop
```

不公开辅助功能输入控件的编辑器可用隔离窗口验证，需已有辅助功能授权：

```bash
swift build -c release --product YanmoBridge
node --import tsx scripts/check-opaque-input.mts
```

只检查某个已运行应用能否保留录音目标（不读正文、不粘贴）：`node --import tsx scripts/check-input-capture.mts <bundle-id>`。

## 许可证

项目代码使用 [MIT License](LICENSE)。模型权重与推理运行由用户独立部署的 AcpmRuntime 或所配置在线服务提供。
