# 言墨当前模块图

2026-12-02 · Apple Silicon macOS 桌面架构（推理能力由外部 AcpmRuntime 提供）。

```mermaid
flowchart TB
    Hotkey["全局快捷键 · FN / FN + Shift / FN + 空格"]
    Mic["麦克风 / 导入音频"]
    App["前台应用 · 输入框 / 选区"]

    subgraph Native["Swift 子进程 · YanmoBridge"]
        Keys["快捷键、设备与权限 · HotKeys.swift"]
        Audio["AVFoundation · AudioInput.swift（流式 VAD / WAV→FLAC 归档编码）"]
        Access["辅助功能与剪贴板 · SystemIntegration.swift"]
        Observe["写入后 10 秒 · CorrectionObservation.swift"]
    end

    subgraph Desktop["Electron 桌面端"]
        Main["主进程 · main.ts / ipc-router.ts / ipc-contract.ts"]
        Ctl["任务控制器 · controller.ts / dictation-session.ts / correction-learner.ts"]
        Infer["推理编排 · acpm-*.ts / prompts.ts / inference.ts / online-providers.ts"]
        Sync["E2EE 同步 · sync-crypto.ts / sync-discovery.ts / sync-pairing.ts / sync-engine.ts"]
        UI["React 多窗口 · pages/* / windows/* / components/*"]
    end

    Disk[("SQLite yanmo.db · store.ts / store-usage.ts / store-sync.ts")]
    Acpm["AcpmRuntime（acpmd）· 本机发现 / 局域网<br/>CPU VAD · Qwen3-ASR · Yanmo-4B CoT"]
    OnlineASR["可选在线语音识别 API"]
    OnlineText["可选在线文字处理 API"]

    Hotkey --> Keys
    Mic --> Audio
    App -->|"选区 / 可选光标上下文"| Access
    Keys -->|"按键事件 / 权限状态"| Ctl
    Audio -->|"分段与按需 WAV（流式免全量 WAV 回传）"| Ctl
    Access -->|"选区 / 上下文 / 粘贴"| Ctl
    Observe -->|"更正前后文本"| Ctl
    UI <-->|"分窗状态切片 & 按需 library 推送"| Main
    Main <--> Ctl
    Ctl <-->|"实体级原子读写 / 用量 / 同步状态"| Disk
    Ctl -->|"prewarm / run / stream / extract"| Infer
    Infer -->|"FLAC 归档编码（taskId / WAV）"| Audio
    Infer -->|"Bearer HTTP（X-AI-Priority: interactive）"| Acpm
    Infer -. "显式启用在线 API 时" .-> OnlineASR
    Infer -. "显式启用在线 API 时" .-> OnlineText
    Sync <-->|"E2EE 增量与 Blob 同步"| Acpm
```

## 源码入口

| 模块 | 职责与入口 |
| --- | --- |
| 跨端契约 | [contracts/](../../contracts/README.md) 集中维护应用分类与风格路由（`app-categories.json`）、Balanced VAD 参数（`vad-params.json`）、纠词判定样例（`correction-diff-cases.json`）及同步密码学向量（`sync-vectors.json`），由 Desktop TS、Swift 与 Android JVM（[check-contracts.sh](../../android/check-contracts.sh)）三端校验。 |
| Android 输入法 | [android/](../../android/README.md) 基于 CyIME 1.15.94 构建 `dev.yanmo.ime`（[架构说明](android-ime-current.md)），接入 `contracts/` 6 组词库同步兼容与运行时热词／纠词作用域，复用桌面 `engine/polish.txt` / `polish-styles.json` / `correction-terms.txt`，并提供 [check-polish.sh](../../android/check-polish.sh)、[check-sync.sh](../../android/check-sync.sh)、[check-contracts.sh](../../android/check-contracts.sh) 与 [check-large-screen.sh](../../android/check-large-screen.sh) 四项免真机契约校验。 |
| 界面与分窗状态 | [App.tsx](../../desktop/renderer/App.tsx) 按窗口分发：[Desk](../../desktop/renderer/pages/Desk.tsx)（`useMemo` 统计）、[Manuscripts](../../desktop/renderer/pages/Manuscripts.tsx)（300ms 防抖保存与 flush）、[Dictionary](../../desktop/renderer/pages/Dictionary.tsx)（`term + group`）、[Preferences](../../desktop/renderer/pages/Preferences.tsx)、[Onboarding](../../desktop/renderer/pages/Onboarding.tsx)、[OverlayWindow](../../desktop/renderer/windows/Overlay.tsx) 与 [TranslationWindow](../../desktop/renderer/windows/Translation.tsx)。 |
| IPC 与原生桥接契约 | [ipc-contract.ts](../../desktop/ipc-contract.ts) 定义 `ActionMap` 与三窗口独立状态切片；[ipc-router.ts](../../desktop/ipc-router.ts) 承载动作分发与校验；[bridge-contract.ts](../../desktop/bridge-contract.ts) 与 [processes.ts](../../desktop/processes.ts) 为 Swift RPC 提供强类型约束。[preload.ts](../../desktop/preload.ts) 暴露分窗订阅与动作调用。 |
| 桌面主进程与会话 | [main.ts](../../desktop/main.ts) 管理三窗口按需状态推流、菜单栏、Keychain 密钥与更新。[controller.ts](../../desktop/controller.ts) 统筹状态机与交付，并将录音流式状态机拆至 [dictation-session.ts](../../desktop/dictation-session.ts)、纠词学习拆至 [correction-learner.ts](../../desktop/correction-learner.ts)。 |
| AcpmRuntime 与推理 | `AcpmClient` 拆分为传输与 discovery stat 缓存（[acpm-transport.ts](../../desktop/acpm-transport.ts)）、推理客户端（[acpm-inference.ts](../../desktop/acpm-inference.ts)）与同步客户端（[acpm-sync.ts](../../desktop/acpm-sync.ts)），[acpm.ts](../../desktop/acpm.ts) 保留兼容聚合入口。[prompts.ts](../../desktop/prompts.ts) 从 `engine/` 加载 `polish.txt`、[prompt.txt](../../engine/prompt.txt)、[translation.txt](../../engine/translation.txt)、`correction-terms.txt` 与 `polish-styles.json`。[online-providers.ts](../../desktop/online-providers.ts) 封装在线厂商请求适配。[inference.ts](../../desktop/inference.ts) 统一调度并记录用量。 |
| 数据、用量与同步存储 | [store.ts](../../desktop/store.ts) 提供实体级原子 SQLite 读写与单调 `libraryVersion`；[store-usage.ts](../../desktop/store-usage.ts) 管理应用发送与文字 LLM 用量统计；[store-sync.ts](../../desktop/store-sync.ts) 管理 HLC、tombstone 与 Hub 同步元数据。 |
| Swift 系统桥接 | [YanmoBridge](../../Sources/YanmoBridge/main.swift) 对接 [YanmoCore](../../Sources/YanmoCore/)（快捷键、应用分类、Balanced VAD、Diff 归一化）与 [YanmoNative](../../Sources/YanmoNative/)（快捷键、实时 VAD、内存读取 WAV 后经 `AVAudioFile` 临时文件转写并回收 FLAC、AX 读写与纠词观察）。流式启用时 `record.finish` 跳过全量 WAV Base64，按需经 `audio.fetch` 取回并在结束时 `audio.release`。 |

## 参考文档

- [Mac 实现与验收](../electron-mac-2026-10-21.md) · [Android IME 架构](android-ime-current.md) · [识别与正文评测](../asr-fusion.md) · [跨端加密同步与发现协议](acpm-sync-protocol.md) · [历史归档](archive/)
