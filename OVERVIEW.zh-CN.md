# 悦读 · 语音朗读

在桌面端、网页端和手机端的 Paseo 聊天中，用有声书的方式收听模型长回复。

点击已完成回复下方的 **Read aloud** 即可展开内嵌播放器，或点击输入框上方的 **Read Aloud** 药丸选择当前对话中的历史回复。仅在你主动点击播放时发声。

## 核心能力

- **跟着声音看原文**：播放器中文逐字、英文逐词高亮。桌面端和支持的浏览器会在原文中同时标出当前句。读到聊天区约三分之二处，正文向上移动几行，留出下文。输入框上方的小进度条始终可见，切回窗口或调整大小时会重新定位。
- **自由翻看**：手动翻到别处时，声音继续，页面不再跟着滚。点击字幕或 **Back to reading** 可回到当前句，不改变播放进度。继续播放、跳转进度，或声音追上你提前翻到的内容时，都会恢复跟随。暂停保留高亮，停止则清除。
- **拖动进度条预览正文**：拖动进度条时实时预览对应标题与段落文字，松手跳转；暂停状态下拖动或快进快退不会自动出声。
- **±15 秒快进快退与实时倍速**：支持按当前倍速（`0.8×–3×`）的实际听感时长前进/后退 15 秒；桌面端与网页端切换倍速零重合成、即时生效。
- **章节目录与断点续听**：自动按 Markdown 标题生成可点击跳转的 **Chapters** 目录；每条回复独立记住阅读进度、音色与倍速，下次打开断点续听。
- **跨对话全局控制**：切换到其他对话或工作区后，全局侧边栏底部与输入框药丸持续显示播放进度，支持随时暂停、关闭或点击 **Go to chat** 一键跳回正在收听的原对话；当原对话或所属工作区被关闭、归档或删除时，会自动立刻停播并清除所有悬浮控件与内存缓存。同时提供命令面板快捷指令。
- **三档音色引擎**：
  - **Microsoft Edge Neural（`Ava` / `Emma` / `Andrew` / `Brian`）**：默认开箱即用、免 API Key，自动按中英文切换原生自然音色。
  - **Google HD（`Aoede` / `Sulafat` / `Leda` / `Umbriel`）**：可在 **Settings → Plugins → Read Aloud** 中配置自己的 **Gemini API Key** 或 **Google Cloud TTS / Vertex AI Key**，解锁高自然度真人感音色；同一回复锁定单一模型与主语言，后续段落合并批处理以节省请求次数。
  - **Kokoro Offline**：当 `<PASEO_HOME>/models/local-speech` 中存在本地 Kokoro（`kokoro-int8-multi-lang-v1_1`）或 Melo（`vits-melo-tts-zh_en`）模型时，支持纯本地 24kHz 离线合成与断网自动兜底。

## 环境要求

- 需要 Paseo 后台 0.21.5 及以上、客户端 0.21.0 及以上，支持 Windows、macOS、Linux 主机。
- 主机需有 Python 3.10 或更高版本：使用在线音色需在 Python 环境中预先安装 `edge-tts` 与 `aiohttp`（具体命令见仓库 README）；使用离线音色需安装 `numpy` 与 `sherpa-onnx` 并放置对应模型文件。
- 插件绝不在运行时自动下载或安装任何软件包或模型。

## 数据访问、权限与限制

- 仅在客户端提供朗读控件，不会向会话写入或发送任何消息。
- 通过 timeline transformer 为已完成的 `assistant_message` 渲染内嵌播放器，保留 `Markdown`、`testID="assistant-message"` 与复制按钮。
- **定位与精度**：高亮在当前设备上匹配这条回复的原文。Edge 提供词级时间，中文词内的单字时间和其他音色的进度为估算值。在 iOS、Android、不支持高亮的浏览器或原文未加载时，点击字幕会打开 **Read along** 面板，显示当前句和上下文。
- **文本去向**：使用 Edge 音色时，段落发往微软语音服务；鼠标悬停或按下 **Read aloud** 时可能提前合成前两段。Google HD 使用你配置的密钥调用 Gemini API、Vertex AI 或 Google Cloud Text-to-Speech。Gemini 支持边合成边播放，Google 不可用时可能切换到 Edge。**Kokoro Offline** 在主机本地合成。高亮和滚动不会额外发送正文。
- **本地存储与密钥**：`<PASEO_HOME>/read-aloud/progress.json` 仅保存最近 250 条回复的 SHA-256 哈希、进度比例、音色与倍速，不保存正文；`<PASEO_HOME>/read-aloud/cooldowns.json` 保存 429 冷却时间；API Key 存于 Paseo 主机插件设置中，仅通过子进程标准输入 JSON 传递，不出现在命令行参数或日志中。
- iOS 与 Android 原生端通过短句切片调用 `playAudio` 播放，暂停会播完当前短句，应用被系统挂起后不保证后台继续播放。
