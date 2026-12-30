# CourseTrace

CourseTrace 是一个在 Windows 本地运行的 B 站课程助手。它观察正在播放的课程窗口，识别课程分 P，根据简介、公开字幕或本地语音转写、弹幕和评论整理知识点；先在页面上流式显示草稿，再对照证据修订成终版，并把笔记按学科保存为 Word 学习手册和课程知识地图。

![CourseTrace 本地控制台](docs/console.png)

## 功能

- **观察课程窗口**：同时检查浏览器和 B 站桌面客户端的课程窗口，包括小窗、分屏和后台窗口。当前视频同名且无法仅靠标题区分时，会从 B 站客户端日志中只读取“打开播放窗口”的 bvid 并核对标题；核对不上时不会猜测。暂时未确认的标题信号会在冷却后自动重试。
- **按课节（分 P）识别**：同一个 BV 的多 P 课程会按当前播放项的分 P 和 CID 分别整理，不会把第二节当成第一节的重复。B 站客户端窗口标题只有整门课名时，会读取客户端当前播放记录里对应的一项分 P，并在标题、知识总结和 Word 中带上分 P 名（例如“1.2 n阶行列式”）。
- **当前课程优先**：知识总结区跟随正在观看的视频和分 P。切换课节时不会再显示上一节的笔记；刚发现但尚未确认时显示“正在确认这一课”，不会拿旧总结顶替。你主动点开其他笔记时仍尊重你的选择。
- **实时草稿，修订后终版**：通过服务端推送按讲解时间顺序逐段显示当前主题、要点和拓展讲解。完整内容整理完成后，再对照全部证据修订为终版；只有终版会留在页面中。
- **有证据的知识整理**：严格跟随视频的讲解顺序，不按教材目录重排，也不为凑数补全视频没讲的内容。每个主题包含要点和一条“拓展讲解”：模型会根据具体知识点选择最自然的讲法（直觉、类比、对比、推导、步骤、代码示例、常见误区等），不再套用固定栏目；可以自然使用小标题、列表、代码块和表格。拓展会注明是 AI 补充，不是讲师原话。页面和 Word 不展示机器转写、字幕等采集中间词，证据保存在内部用于校验。
- **学科笔记与 Word**：按学科生成《学习手册.docx》，每个视频生成独立笔记，另有全局《课程总览.docx》。可以下载整篇笔记、单个知识点或学科手册，也可以在确认后删除笔记。
- **自动轮询与恢复**：在页面设置总开关和 3–3600 秒的轮询间隔，支持立即轮询、失败重试、服务端心跳和断线后重新同步。
- **本地控制台**：独立运行，自带模型 API 设置，不需要先启动 DeepSeek Harness（DSH）。

## 快速开始

### 环境要求

- Windows 10/11。窗口观察、客户端 bvid 读取和 API Key 加密依赖 Windows。
- Node.js 22.13 或更新版本。项目使用内置的 `node:sqlite`，没有第三方 npm 依赖，不需要运行 `npm install`。
- Python 3.10 或更新版本，用于生成 Word：

  ```powershell
  python -m pip install -r requirements.txt
  ```

### 启动

```powershell
git clone https://github.com/dingqiheng-6356/Course-Trace.git
cd Course-Trace
python -m pip install -r requirements.txt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\launch.ps1
```

启动器会在本机回环地址上启动一个隐藏的后台服务，并用默认浏览器打开 `http://127.0.0.1:8787`。如果后台已经运行，再次执行只会打开控制台。关闭浏览器标签不会停止监控；可以在页面右上角设置里选择“退出后台服务”，也可以使用 `launch.ps1 -NoBrowser` 只启动服务。

需要桌面快捷方式时，在项目目录执行一次：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\install-shortcut.ps1
```

首次启动后，先在页面右上角设置里配置模型 API。没有配置模型时，窗口观察和资料采集仍可运行，新课程会停在等待模型的状态，不会伪造总结。

## 模型 API

在页面里填写 **DeepSeek 或任意兼容 OpenAI Chat Completions 的接口**、模型名和 API Key。默认接口地址是 `https://api.deepseek.com`，模型名以你的服务商为准。接口连通性可以在页面中测试。

API Key 使用当前 Windows 用户的 DPAPI 加密保存在 `data\model-key.bin`，页面只显示是否已配置和末四位；API Key 不会以明文写入日志、数据库状态或笔记。课程资料会发送到你配置的模型服务地址，本地语音转写本身不上传音频。

页面上的知识总结由模型生成，可能有遗漏或错误；重要内容请对照视频核实。

## 无字幕视频

B 站公开字幕接口经常要求登录。项目可以按需在本机把公开音频转成带时间戳的讲解文本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\setup_asr.ps1 -Python "C:\path\to\python.exe"
```

脚本会把 faster-whisper、yt-dlp 和 imageio-ffmpeg 安装到 `.runtime\asr`。第一次转写时会把 faster-whisper `small` 模型（数百 MB）下载到 `data\models`。

没有公开字幕时，默认从视频声音在本机转写，不把音频上传到第三方。下载网络抖动会退避重试；音频下载或转写失败会让任务保持可重试状态，不会悄悄生成只凭简介的终版。只有音频确实没有语音，或本机未安装本地转写依赖时，才会按已有资料生成明确标注覆盖不足的初步知识地图。重新整理旧笔记时，如果旧快照没有讲解正文，也会重新从音频补齐。可通过运行时配置项 `transcription` 设置为 `off` 完全关闭转写。

## DSH 联动（可选）

CourseTrace 可以作为 DSH 插件使用，但插件只承担可选交付：把独立后台已生成、尚未交付的笔记送进新的 DSH 学习会话，并附上 Word。DSH 没有打开时，轮询、转写、总结和 Word 都不受影响；下次 DSH 启动后会继续交付。

DSH 里的 `course_trace_status`、`course_trace_scan` 等工具只是本地控制台的转发入口，不会启动第二个轮询器。安装和运行独立控制台不要求安装 DSH。作为 bundle 使用时，默认读取本仓库下的 `data` 和 `课程库`；如需把这两类文件放到其他位置，在插件配置中设置 `dataDir` 和 `libraryDir`，或设置 `COURSETRACE_ROOT` 环境变量。

## 数据与隐私

- 学习资料默认保存在 `课程库\`，运行数据、日志和数据库保存在 `data\`。两者都已被 `.gitignore` 排除，不会随仓库提交。
- 当前运行状态、本地转写依赖和模型权重保存在 `.runtime\`、`data\models\` 等目录，同样不会被版本控制跟踪。
- 所有 HTTP 接口只监听 `127.0.0.1`。修改设置的接口要求 JSON 和一个自定义请求头，跨站页面不能靠简单表单调用；文档下载只允许读取数据库登记过的文件。
- B 站客户端在本机的记录只用于核对最近打开的视频 bvid 和当前播放项的页码，不会把完整观看历史发送给页面或写入 CourseTrace 数据。
- 退出后台服务时，如果正在转写或写 Word，会等待当前任务完成。Word 使用临时文件验证后替换；被外部编辑过的文档先备份到 `data\backups`。
- 请只保存你有权处理的内容，并遵守视频来源平台的使用条款和内容版权。不要在 Issue 或 Pull Request 中提交 `data/`、`课程库/`、`.runtime/`、API Key 或个人学习记录。

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 开发与验证

```powershell
# 运行自动化测试
npm test

# 后台运行时，再验证真实页面交互（需要本机 Google Chrome）
node scripts/ui-smoke.mjs
```

自动化测试覆盖去重与分 P、窗口候选、同名视频消歧、未确认信号重试、学科创建与复用、证据校验、无字幕初步地图、失败重试、Word 重新打开、实时草稿与终版修订、拓展讲解校验与 Word 渲染、SSE 心跳与断线重连、轮询看门狗、API Key 加密不回显，以及经过假 B 站资料和假 OpenAI 兼容接口的独立完整链路。真实 Chrome 冒烟测试还会注入“SSE 静默不可用、普通 HTTP 可用”的故障，确认页面能自行恢复状态。

主要目录：

- `bin/`：独立后台入口。
- `lib/`：窗口观察、B 站资料、模型适配、证据校验、SQLite 持久化、Word 渲染和本地转写。
- `public/`：本地控制台页面，只使用系统字体和本地资源，不加载 CDN、外部字体或前端框架。
- `scripts/`：启动辅助、依赖安装、桌面快捷方式、Word 渲染和 Chrome 冒烟测试。
- `tests/`：Node 内置测试运行器编写的自动化测试。

## 许可证

项目以 [MIT License](LICENSE) 开源。初版产品方向和“前台窗口 + B 站知识地图”思路来自 `dsh-video-coursemap`，其许可证和出处见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
