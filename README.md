# B站视频 AI 助手

把适合文字表达的视频，还原成可读的文本。

一个运行在 Edge / Chromium 上的 Manifest V3 扩展：读取 B 站视频字幕，用 DeepSeek 生成内容总结，支持详细分段笔记、按时间点展开追问；没有字幕的视频可以调用本机 Whisper 转写，音频不离开本地。

---

## 项目理念：为什么做这个

这个项目起于一次和 AI 的对话。

我们习惯认为视频的信息密度一定比文字高，但在很多情况下并非如此：

- 学「操作」时，视频密度 > 文字。比如学做菜、修车，看一遍动作比读十段描述更直观。
- 学「逻辑」时，文字密度 > 视频。比如学哲学、编程算法、法律条文，文字可以快速跳读、回看和推演。

因为视频擅长展示「是什么」和「怎么做」，而文字擅长表达「为什么」和「抽象逻辑」。一段复杂的法律条文，拍成视频可能需要演 10 分钟，但读文字只需要 1 分钟就能抓住核心逻辑。

所以，最高效的学习方式，其实是根据内容类型切换媒介。

这个项目想做的，就是替用户完成一次「媒介切换」：把视频里那些本来适合用文字表达的部分，还原成可读、可检索、可追问的文本，而不是让人被动地从头看到尾。

---

## 功能

### 1. 字幕总结

- 自动读取当前 B 站视频的字幕（支持分 P）。
- 用 DeepSeek 生成结构化总结：一句话概括、核心要点、值得注意的结论、适合谁看。
- 普通模式保持精炼的 3～6 条核心要点。

### 2. 详细模式

- 面板「内容总结」右侧或设置页可开启，开关会持久化。
- 短字幕：输出更多要点，每条 2～4 句，并保留 `[12:30]` 时间点。
- 长字幕：不再只给合并后的几条摘要，而是：
  - 顶部给出总览与最值得注意的结论；
  - 下方按时间段保留每一段的 3～8 条详细笔记；
  - 分段笔记可折叠浏览。
- 详细总结同样会保存到本地，可在设置页查看、删除；界面会提示字数与存储占用。

### 3. 展开这一段

- 总结里的每个 `[时间点]` 旁有「展开」按钮；详细模式的每个分段标题旁有「AI 展开」。
- 点击后自动截取该时间点附近的字幕窗口（所在分块或前后几分钟），连同当前总结一起发给 DeepSeek。
- 在面板内弹出小会话，流式回答；可以继续追问，并保留本次展开的对话历史。

### 4. 无字幕视频：本地 Whisper 转写

- B 站没有字幕、字幕对不上或需要登录时，可以改用本地语音转写。
- 视频音频由本地服务下载、解码、识别，音频与中间文件在任务结束后立即删除。
- 扩展只接收最终文本；转写文本只存在于当前页面内存，不写入磁盘。
- 支持速度模式（批处理推理 + beam=1）、批大小、模型保活、无任务自动退出，并记录每次转写的分段耗时。

### 5. 按需启动本地服务

- 扩展通过 nativeMessaging 调用一个极小的本地启动助手。
- 本地服务离线时，点「语音转写」会自动拉起服务；启动助手只负责启动，启动后立即退出，不常驻、不联网。
- 也可以随时手动双击 `启动语音转写.cmd` 作为兜底。

### 6. 其他

- 基于字幕内容提问，长字幕会按关键词挑选相关片段，控制送入模型的内容长度。
- 设置页可查看/删除本地保存的总结，默认最多 50 条。
- 不收集任何遥测数据。

---

## 架构

```text
┌───────────────────────────── B 站视频页 ─────────────────────────────┐
│  page-bridge.js（MAIN world）  →  读取播放器状态（bvid/cid/时长）      │
│  content.js（Shadow DOM 面板） →  字幕 / 总结 / 问答 / 展开 / 转写     │
│         │                                                             │
│         ├── chrome.runtime.connect('vsa-ai') ──► background.js        │
│         │        ├── 总结（普通 / 详细 / 长视频分段）                  │
│         │        ├── 问答（相关字幕片段 + 历史）                       │
│         │        └── 展开（时间窗口 + 总结 + 历史）                    │
│         │                                                             │
│         └── chrome.runtime.sendMessage ──► 设置、字幕下载、Whisper      │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ├── DeepSeek Chat Completions（流式 SSE）
                              │
                              └── 本地 Whisper 服务  http://127.0.0.1:8765
                                       ▲
                                       │ nativeMessaging 按需拉起
                                  native-host（C#，启动后退出）
```

### 关键模块

| 路径 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单：权限、内容脚本、后台 Service Worker、设置页 |
| `src/page-bridge.js` | 运行在页面主世界，读取播放器真实状态 |
| `src/content.js` | 视频页 Shadow DOM 面板、总结/问答/展开/转写交互与渲染 |
| `src/background.js` | 消息处理、总结/问答/展开流式调度、总结持久化、native host 拉起 |
| `src/lib/core.js` | 共享纯逻辑：字幕解析、分块、提示词与消息构造 |
| `src/lib/bili.js` | B 站接口、Wbi 签名、字幕选择与地址规范化 |
| `src/lib/deepseek.js` | DeepSeek 流式/非流式调用与错误处理 |
| `src/lib/transcription.js` | 本地 Whisper 服务客户端 |
| `src/options.html/js/css` | 设置页：DeepSeek Key、模型、详细模式、Whisper 配置、总结管理 |
| `whisper-service/server.py` | 本地转写服务：只监听 127.0.0.1，任务结束清理中间文件 |
| `whisper-service/setup.ps1` | 一次性准备 Python 环境、依赖与模型 |
| `whisper-service/start.ps1` | 启动本地服务 |
| `whisper-service/native-host/` | C# 启动助手源码与编译产物 |
| `tests/deepseek.test.mjs` | DeepSeek 流式解析回归测试 |

---

## 环境要求

### 扩展

- Windows 10 / 11（推荐，当前 native host 与脚本按 Windows 编写）
- Microsoft Edge 111+ 或其他 Chromium 111+ 浏览器
- DeepSeek API Key（必填，用于总结与问答）

### 本地 Whisper（可选）

- Miniconda / Anaconda（`setup.ps1` 用 conda 创建 Python 3.11 环境）
- FFmpeg 已加入 `PATH`（用于音频下载/解码）
- 推荐 NVIDIA GPU + CUDA 12；CPU 也能运行，但速度明显更慢
- 首次需下载约 1.5 GB 的 `faster-whisper-large-v3-turbo` 模型

### 开发与测试

- Node.js 18+（仅用于运行测试；扩展本身不需要构建）

---

## 安装

### 1. 获取代码

```powershell
git clone https://github.com/yukhughkui/bilibili-video-ai-assistant.git
cd bilibili-video-ai-assistant
```

### 2. 加载扩展

1. 打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`）。
2. 打开「开发人员模式」。
3. 点击「加载解压缩的扩展」，选择仓库根目录（包含 `manifest.json` 的目录）。
4. 记下扩展 ID。扩展更新后需要重新加载，并刷新已打开的 B 站页面。

### 3. 配置 DeepSeek

1. 打开扩展设置页。
2. 填写 DeepSeek API Key（只保存在本机浏览器扩展存储中）。
3. 模型默认 `deepseek-flash`；需要更强推理可改为 `deepseek-v4-pro`。
4. 点击「测试连接」，确认可用。
5. 如需更详细的总结，勾选「详细模式」并保存。

### 4. 配置本地 Whisper（可选）

没有字幕的视频才需要这一步。

#### 4.1 准备运行目录

默认运行目录为 `whisper-service\runtime`，其中会创建：

```text
whisper-service\runtime\
  venv\            Python 环境
  models\          模型
  tmp\             临时音频（任务结束自动清理）
  config.json      服务配置
```

如果想放到其他磁盘，任选一种方式：

- 设置环境变量：

  ```powershell
  $env:WHISPER_HOME = "D:\whisper-runtime"
  ```

- 或复制配置文件：

  ```powershell
  copy whisper-service\config.local.ps1.example whisper-service\config.local.ps1
  notepad whisper-service\config.local.ps1
  ```

  把 `$WhisperHome` 改成自己的路径。`config.local.ps1` 不会被提交。
  请直接复制示例文件（已保存为 UTF-8 with BOM）；如果手动新建，请保存为 UTF-8 with BOM，避免 PowerShell 5 读错中文路径。

- 或运行 setup 时直接指定：

  ```powershell
  powershell -ExecutionPolicy Bypass -File whisper-service\setup.ps1 -HomeDir "D:\whisper-runtime"
  ```

#### 4.2 安装环境与模型

```powershell
powershell -ExecutionPolicy Bypass -File whisper-service\setup.ps1
```

脚本会：

1. 用 conda 创建 Python 3.11 环境；
2. 安装 `faster-whisper` 与 CUDA 运行库；
3. 优先从 ModelScope 下载模型，失败则走 HuggingFace 镜像；
4. 写入 `config.json`。

#### 4.3 手动启动服务

双击：

```text
whisper-service\启动语音转写.cmd
```

或：

```powershell
powershell -ExecutionPolicy Bypass -File whisper-service\start.ps1
```

服务只监听 `127.0.0.1:8765`。保持窗口开启；关闭窗口即停止。

#### 4.4 安装按需启动助手（可选）

双击：

```text
whisper-service\install-native-host.cmd
```

它会用 .NET Framework 的 `csc.exe` 编译 `VsaWhisperHost.exe`，写入 native messaging 清单，并在 `HKCU` 注册（无需管理员）。

安装后：

1. 回到扩展页重新加载扩展；
2. 刷新 B 站页面；
3. 点「语音转写」时，如果本地服务离线，扩展会自动拉起。

当前安装脚本注册的是 Edge。使用 Chrome 时，可以手动启动服务，或把注册表项从：

```text
HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.vsa.whisper_launcher
```

改为：

```text
HKCU\Software\Google\Chrome\NativeMessagingHosts\com.vsa.whisper_launcher
```

卸载启动助手：双击 `whisper-service\uninstall-native-host.cmd`。

---

## 使用方法

1. 打开任意 `https://www.bilibili.com/video/...` 页面。
2. 点击右下角「AI」按钮打开面板。
3. 等待字幕读取完成：
   - 有字幕：直接生成总结或提问；
   - 没有字幕：点「没有字幕？改用语音转写」。
4. 点击「生成总结」：
   - 普通模式：3～6 条核心要点；
   - 详细模式：更多要点，长视频按时间段分组折叠。
5. 点击总结里的 `[时间点]` 旁「展开」，或详细分段旁的「AI 展开」，围绕该段继续追问。
6. 在底部输入框就整个视频提问。
7. 设置页可查看和删除已保存的总结。

---

## 隐私与数据边界

这是一个本地优先的工具，但需要明确数据会去哪里：

- **DeepSeek**：生成总结、详细笔记、问答、展开时，相关字幕文本、总结和问题会发送到 DeepSeek 官方接口。请自行确认内容是否适合发送给第三方模型。
- **API Key**：只保存在本机浏览器的扩展存储 `chrome.storage.local` 中，不写入代码，也不会上传到本项目。
- **本地 Whisper**：音频下载、解码、识别全部在本机完成。音频与中间文件在任务结束后立即删除，服务端不保留转写结果。
- **扩展内存**：字幕/转写文本只在当前页面内存中使用，不写入磁盘。
- **本地存储**：只有总结文本会保存到扩展存储（默认最多 50 条），可在设置页查看和删除。
- **无遥测**：项目不包含任何统计、上报或广告代码。

---

## 已知限制

- **B 站登录**：部分视频的字幕接口需要登录 B 站账号；未登录时可能读取失败。
- **页面范围**：只处理 `https://www.bilibili.com/video/*` 页面，不覆盖番剧、直播、动态等其他页面。
- **字幕质量**：字幕可能来自自动识别，存在错字、重复、标点缺失；模型总结也可能有误差。
- **长视频截断**：字幕文本超过约 12 万字会截断；长视频总结最多取 8 个分段。
- **内容审核**：涉及敏感内容的视频，DeepSeek 可能拒绝生成或返回不完整结果。
- **平台依赖**：Windows 脚本、Edge native host、CUDA 环境均按当前开发环境编写；Chrome 与纯 CPU 环境需要额外调整。
- **模型不随仓库分发**：仓库不包含 Whisper 模型权重、Python 环境或任何密钥。
- **LLM 幻觉**：提示词要求只依据字幕作答，但仍建议对关键结论自行核对原文。

---

## 故障排查

### 读不到字幕 / 提示需要登录

- 登录 B 站账号后刷新页面。
- 确认视频本身有字幕；没有字幕就使用本地 Whisper 转写。
- 字幕与视频对不上时，扩展会提示并按无字幕处理。

### DeepSeek 报错

- `401`：API Key 无效，重新填写。
- `402`：账户余额不足。
- `429`：请求过于频繁，稍后再试。
- `503`：DeepSeek 服务繁忙，稍后重试。
- 若提示「没有收到正文」，确认模型名称填写正确。

### 本地服务起不来

1. 手动双击 `whisper-service\启动语音转写.cmd`，看窗口报错。
2. 确认已运行过 `setup.ps1`，且 `WHISPER_HOME` / `config.local.ps1` 指向同一个运行目录。
3. 如果提示「还没有准备好运行环境」，检查 `config.local.ps1` 是否为 UTF-8 with BOM，以及 `$WhisperHome` 下是否存在 `venv\python.exe`。
4. 确认 `ffmpeg` 在 `PATH` 中。
5. 确认端口 `8765` 没有被其他程序占用。

### CUDA 显存不足

- 在设置页把批大小降到 2 或 1。
- 关闭速度模式。
- 仍不足时，把 `config.json` 里的 `device` 改为 `cpu`、`compute_type` 改为 `int8`（速度会明显变慢）。

### native host 未安装 / 启动助手失败

- 双击 `whisper-service\install-native-host.cmd`。
- 确认 Windows 已安装 .NET Framework 4.x。
- 当前脚本注册 Edge；Chrome 需手动调整注册表或手动启动服务。

### 扩展更新后没反应

- 在扩展页点「重新加载」。
- 刷新已打开的 B 站页面（旧页面的内容脚本不会自动更新）。

---

## 目录结构

```text
bilibili-video-ai-assistant/
├── manifest.json                 MV3 扩展清单
├── LICENSE
├── README.md
├── .gitignore
├── src/
│   ├── page-bridge.js            页面主世界播放器状态桥
│   ├── content.js                视频页面板与交互
│   ├── background.js             后台消息与 AI 流式调度
│   ├── options.html/js/css       设置页
│   └── lib/
│       ├── core.js               分块、提示词、消息构造
│       ├── bili.js               B 站接口与 Wbi 签名
│       ├── deepseek.js           DeepSeek 调用封装
│       └── transcription.js      本地 Whisper 客户端
├── tests/
│   └── deepseek.test.mjs         DeepSeek 流式解析测试
└── whisper-service/
    ├── server.py                 本地转写服务
    ├── setup.ps1                 环境与模型准备
    ├── start.ps1                 启动服务
    ├── 启动语音转写.cmd           手动启动入口
    ├── install-native-host.cmd   安装按需启动助手
    ├── uninstall-native-host.cmd 卸载启动助手
    ├── download_model.py         模型下载
    ├── requirements.txt          Python 依赖
    ├── benchmark.py              速度模式基准
    ├── config.local.ps1.example  自定义运行目录示例
    └── native-host/              启动助手源码
```

---

## 开发与测试

运行现有回归测试：

```powershell
node tests/deepseek.test.mjs
```

语法检查（示例）：

```powershell
node --check src/content.js
node --check src/lib/core.js
node --check src/options.js
```

`src/background.js` 是 ES Module，检查时可复制为 `.mjs` 后执行 `node --check`。

---

## License

[MIT](LICENSE)

Copyright (c) 2026 yukhughkui
