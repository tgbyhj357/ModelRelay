# ModelRelay · 多模型协作台

在一个本机页面或 VS Code 侧栏中分配任务、比较模型表现、复核结果和查看用量。可以只安装一个客户端，也可以按任务选用 Kimi、MiniMax、DeepSeek、Step、Gemini、Codex 和 Claude Code。

**[English quick start](#english-quick-start) · [首次安装](#先试一个零调用任务) · [Codex MCP](#从-codex-调用工作台) · [模型接入](#模型接入) · [平台支持](#平台支持) · [隐私与费用](#隐私与费用)**

## 让模型执行本机工具

网页或 VS Code 侧栏新建任务时，勾选「本机工具」，选一种模式，可指定主办、必含文字或期望数量。自动分工会参考可用客户端和同类任务成绩。Codex 也可以在 MCP 的 `plan` 中传 `toolMode`。工具默认关闭，禁止外发的任务不能启用。

| 模式 | 输入与实际操作 | 交付与检查 |
| --- | --- | --- |
| `files` | 生成文本或根据粘贴的原文写入、精确替换，每版最多 24,000 字符 | 一份 TXT、Markdown 或 JSON，回读内容，检查格式及可选必含文字 |
| `python` | 通过固定 Python 程序对含表头的 CSV/TSV 做筛选、去重、分组、精确数值汇总和排序。最多 10,000 行、64 列、100,000 字符 | `result.csv`，自动回读，核对输出行数。需安装 Python 3.9 或以上 |
| `blender` | 用位置、尺寸、颜色等参数组合最多 40 个方块、球或圆柱，Z 轴朝上。需要本机 Blender，已在 4.5 测试 | `scene.blend`、`scene.json` 和渲染图，检查数量、尺寸和整体离地高度。视觉主办可看预览，其他模型接收实测数据 |
| `github` | 参考材料只填一条公开文件链接，如 `https://github.com/owner/repo/blob/main/README.md`。只支持普通英文路径和无斜线分支。需要 Git | 对指定公开原文生成修改版与 `change.patch`，在本机运行 `git apply --check`。无登录、提交或推送 |

在 Codex 试着说「让工作台用 Blender 建一个双层边几，两层圆盘和四条腿共 6 个物体，检查离地和穿地，必要时返修，你看图并复核场景参数。」也可说「让工作台用 Python 对下面的订单表按部门统计已完成金额，生成 CSV，你按原始数据独立复算。」

工具主办最多 4 轮模型请求，包含最终自检。另有分工时最多 3 个前置阶段。模型请求按原入口计费。每次实际操作都在单独的版本目录执行，失败会把原因交还主办。未执行、检查未通过、缺少最终自检或超出轮次时，不能作为完成稿提交验收。模型只能请求该模式规定的操作，无法通过本接口执行任意脚本、指定任意本机路径或覆盖原项目。Blender 可由环境变量 `MODELRELAY_BLENDER` 或工作台数据目录内的 `blender-path.txt` 指定程序绝对路径，修改后重启服务。

在 Codex 发起时，当前对话用 `artifact` 阅读标有 `reviewRequired` 的文件，查验实际内容，再用 `review` 写回意见。网页发起的任务完成后，点击「复制验收指令」并粘贴到 Codex。该指令授权读取这项任务的原文和交付物，请勿转交他人。工作台只在内存中保留网页验收的原始输入，重启后必要时重新提供依据。任务说明、模型输出及生成文件可能含材料片段，GitHub 模式保存公开原文。版本目录保存在工作台数据目录下的 `tool-results`，归档不会自动删除产物。工具模式分别统计成绩，用户反馈优先于 Codex 复核，合成测试不用于排名。

## 从 Codex 调用工作台

准备 Node.js 22.12 或更高版本、npm 和已登录的 Codex。在下载并解压的项目根目录安装工作台及 MCP 依赖，然后注册服务。已经安装工作台依赖时可跳过第一行。只用网页或侧栏时无需安装 MCP。

```sh
npm ci --ignore-scripts
npm ci --prefix mcp --ignore-scripts
codex mcp add modelrelay -- node "/absolute/path/to/mcp/index.mjs"
codex mcp get modelrelay
```

注册前，把命令中的路径换成此目录下 `mcp/index.mjs` 的绝对路径。Windows PowerShell 可以直接使用 `codex.exe mcp add modelrelay -- (Get-Command node.exe).Source (Resolve-Path .\mcp\index.mjs).Path`。首次注册后，新开 Codex 会话。要取消注册可执行 `codex mcp remove modelrelay`。

试着说「用工作台分工，从这段材料提取事实、比较矛盾，再起草一份备忘录。你核对数字和依据，把复核意见写回工作台。」只用本机脚本时可以说「用工作台仅在本机按行去重，保留原顺序，你复核」。

- `plan` 在本机按现有规则、可用客户端和历史表现预览分工。请核对参与者和最多执行阶段数。简单任务可只有一个执行者。设置 `localOnly: true` 仅允许逐行去重和展板文字预检。
- `run` 凭 10 分钟内的预览提交。调用模型会使用对应账号额度或 API 费用。同一凭据多次提交只执行一次。预览保存在内存中，服务重启后失效。
- `result` 用原凭据等待并取回结果及各阶段用量，按 `nextOffset` 继续读取。凭据只能访问相应任务，在工作台滚动保留的最近 30 个终态任务归档后失效。`cancel` 可请求停止，已消耗的额度不退。
- 当前 Codex 对话负责按原始要求检查，在读完整稿后调用 `review` 写回通过、需要修改或待确认以及具体依据。意见与原稿分别保存，不代替用户评分。关闭对话后工作台可继续运行，但不会另外启动 GPT 自动审核。

只交给工具已获准处理的必要纯文本。任务上限 12,000 字符，参考材料上限 100,000 字符。模型执行时，选定的模型服务可能收到全部参考材料。不要传私密数据、凭据、文件路径或完整会话。工作台会在本机保存任务说明、阶段结果和审核记录。MCP 不提供读取全部历史、读写任意文件或执行命令的工具。原始图片及 PDF 的导入仍从网页或侧栏进入。

MCP 通过标准输入输出与 Codex 通信，按需连接或启动本机工作台。自定义端口时令 `MODELRELAY_MCP_PORT` 与工作台端口一致。如果已自行管理服务，设 `MODELRELAY_MCP_NO_START=1` 可关掉自动启动。请勿同时使用多个实例写入同一个历史目录。

## 先试一个零调用任务

准备 Node.js 22.12 或更高版本和 npm。下载仓库并解压，在包含 `package.json` 的目录打开终端。第一次安装需要联网。

~~~sh
npm ci --ignore-scripts
npm run demo
~~~

打开 [离线工作台](http://127.0.0.1:41932/)，点击 **试用本机去重**。等界面显示 **0 次模型调用**，再点 **执行本机步骤**。示例中的三行颜色会保留首次出现的两行。离线模式不探测模型，单独保存演示历史。按 Ctrl+C 停止。

## 使用真实模型

先在受信任的终端安装并登录所需客户端，然后从同一个环境启动。

~~~sh
npm run doctor
npm start
~~~

[普通工作台](http://127.0.0.1:41931/) 只监听 IPv4 本机回环地址。无桌面的环境可以用 `npm run serve` 启动，浏览器打开终端显示的地址。Windows 也可以在安装依赖后双击 `Start.cmd`。若 PowerShell 阻止 npm 脚本，可改用 `npm.cmd`。

1. **本地快速预览** 会检查是否适合本机处理，并根据任务类型、可用客户端和本机评价建议分工。
2. **提交前** 核对初读、主办、顾问、模型 ID 和附件。可关闭低成本分工，手动指定单个客户端。付费细分、顾问、返修及同题对照都可能增加调用。
3. **执行后** 查看各阶段结果、用量和不确定费用。按实际质量评价主办。排名按任务类别区分，样本不足时沿用默认分工。具体计算见页面的「模型表现与自动选模」。
4. **多图比较** 可一次添加 2–8 张图片，选择展板联审，要求按图号指出重复元素、对齐问题和修改优先级。

## 模型接入

客户端自行管理登录和计费。`npm run doctor` 仅显示检测状态，检测成功不保证账户有余额或具有某型号的使用权限。CLI 版本和模型目录可能变化。

| 入口 | 接入方式和限制 |
| --- | --- |
| Gemini Neon / Carbon | 使用 Google 登录和账号额度，见 [Gemini 配置](#gemini-neon-与-carbon)。 |
| DeepSeek | 使用 PATH 中的 `dsh`，需要支持 `headless --permission-mode read-only --approval-policy never --json -` 的版本。模型由 DSH 配置决定。npm 版 DSH 可能要求比本项目更高的 Node 版本。 |
| MiniMax | 安装并配置 `mcode`。默认请求 MiniMax-M4，可为文本任务填写其他模型 ID。工作台还可识别本地 `.runtime` 下的 MiniMax Code。 |
| Kimi | 使用新版 `kimi`。账号配置沿用 `KIMI_CODE_HOME` 或 `~/.kimi-code`。按量配置单独放在下表数据根目录的 `KimiPlatform` 子目录。Windows 可运行 `Kimi-API.cmd` 进行登录。其他平台只在配置这一步设置 `KIMI_CODE_HOME` 指向该子目录，然后运行 `kimi` 并选择模型。Kimi 视觉入口要求国内 Moonshot API 配置和对应模型权限。 |
| Step | 在 Step Code 完成登录，或在启动进程的环境中提供国内开放平台的 `STEP_API_KEY`。Windows 也可使用自带的本机密钥窗口。此适配器请求 `step-5`。 |
| Codex | 使用已登录的 `codex`，默认沿用客户端设置。可手动填写当前账户可用的模型 ID。 |
| Claude Code | 使用已登录的 `claude`，可指定模型。 |

程序按 PATH 查找客户端。可以用 `MODELRELAY_DSH`、`MODELRELAY_MCODE`、`MODELRELAY_CODEX` 或 `MODELRELAY_CLAUDE` 指定受信任的可执行文件绝对路径，Windows 下需为 EXE。不要填带参数的命令行。

## Gemini Neon 与 Carbon

在 [Google Antigravity CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) 中运行 `agy login`，使用已有 Google 账号。可用 `agy models` 查看账号开放的模型，用 `agy usage` 查看剩余额度。Windows 也会检测 `%LOCALAPPDATA%\agy\bin\agy.exe`，其他系统会检测 `~/.local/bin/agy`。自定义安装可设置 `MODELRELAY_AGY` 为可执行文件绝对路径。

| 输入任务 | 执行方式 |
| --- | --- |
| 只用 Neon 汇总下面的表格 | Gemini Neon 独立完成，推理档 XHigh |
| MiniMax 主办，Carbon 复核 | MiniMax 出稿，Gemini Carbon 以 High 档复核 |
| 添加几张展板，选 Gemini Carbon 和「展板联审」 | 同一会话比较多张图片 |
| 不要用 Gemini，写一份摘要 | 同时排除 Neon 和 Carbon |

泛称 Gemini 默认指 Neon。两款模型可以承担初读、子任务、主办或复核，也会按主办的实际表现分别积累评分。图片问答每次选择一个模型。Live2D 专用模板仍使用 Kimi 和 GPT。

**账号与隐私**　工作台使用 Antigravity 的本地 ACP 会话。发送内容前先核对账号额度、会话型号和推理档。若检测到 API Key 计费模式、ADC 认证或开启了超额使用 AI Credits，会停止接入，请先在客户端切回账号模式并关闭超额消费。没有自动按量回退。若客户端无法提供所需型号、档位或额度信息，入口会显示不可用。

两款模型共用账号额度。在「模型费用与用量」查看 5 小时及每周剩余比例，完成任务或点击「重新检测」时更新。任务结束后按客户端回报记录 token，订阅用量不折算为 API 现金费用。发送的内容由 Google 服务处理。工作台只传递任务所需的文本和已选图片，不向会话注册 MCP 服务。Antigravity 本身可能保留会话记录，请按其设置管理。

## 平台支持

| 平台 | 默认数据根目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\ModelRelay` |
| macOS | `~/Library/Application Support/ModelRelay` |
| Linux | `$XDG_DATA_HOME/modelrelay`，未设置时为 `~/.local/share/modelrelay` |

- 常规历史在 `workspace`，离线示例在 `workspace/offline`。可用 `MODELRELAY_DATA_DIR` 指定独立的绝对路径，或启动时传入 `--data-dir`。避免多个进程共写同一个目录。端口可用 `MODELRELAY_PORT` 或 `--port` 指定。
- PDF 元数据和文本提取依赖 Poppler 的 `pdfinfo` 与 `pdftotext`。可用 `MODELRELAY_POPPLER` 指定可信的工具目录。DOCX 读取在 Windows 使用系统 PowerShell，在 Linux 和 macOS 使用 Python 3。扫描件不含可提取正文时可改用截图。
- F2 本机语音、C 盘盘点和 Step 密钥窗口仅支持 Windows。语音为可选功能，`Install-Voice.ps1` 需要 Python 3.14 x64 并会下载依赖和语音模型。
- 图像功能依赖当前平台的 Canvas 原生包，请在目标机器运行 `npm ci --ignore-scripts`，不要复制其他系统的依赖目录。实验性的分层模板面向透明背景、正面短发双耳坠立绘，输出九层 PSD、切片和动作预演，仍需另行绑定才能用于完整的 Live2D 模型。

## VS Code 侧栏

安装 Python 3 后，在项目根目录运行 `python scripts/build-vsix.py`，Linux 或 macOS 可使用 `python3`。从 VS Code 的 **Extensions: Install from VSIX** 选中生成的 `modelrelay.vsix`。扩展仅连接本机服务，无需将客户端或密钥打进扩展。

启动 `npm run serve` 后，在命令面板选择 **ModelRelay → 在右侧栏打开协作台**。若更改端口，在用户设置中同步 `modelRelay.port` 并重载窗口。扩展运行在本地界面端，远程开发时需保证服务可从界面所在电脑的回环地址访问。

## 隐私与费用

- 模型任务会将相关提示、材料、图片及必要的前序输出交给参与该阶段的服务。请先确认允许这些提供商处理材料。CLI 的权限、联网、日志和会话保留由各自程序控制。启用原厂工具可能开放额外工具能力，临时目录无法替代系统隔离。
- 任务说明、阶段输出、计量和评价可能以明文保存在本机历史中。分层输出目录可能包含原图。停止服务后可按需备份或清理对应工作区。勿将数据目录、登录文件、密钥、工作截图或真实材料提交到仓库或问题区。
- 适合单用户可信电脑。不要把本机端口映射到公网或共享网络。请避免在不可信目录中启动客户端或使用来历不明的可执行文件。
- 估算依赖客户端实际报告、币种、地区和内置价格表。缺少信息时可能只能看到用量。未知费用不代表免费，实际扣款以提供商账单为准。此项目不提供公共中转服务器或共享账户。

## 开发与验证

安装两套依赖后，运行 `npm test` 和 `npm test --prefix mcp`。测试使用合成数据和模拟客户端，无需登录或 API 密钥。持续集成在 Windows、Linux 和 macOS 上运行测试及侧栏打包。真实服务、麦克风和各厂商登录流程需要单独验证。

| 文件 | 职责 |
| --- | --- |
| `mcp/`、`mcp-queue.mjs` | 可选的 MCP 服务、任务凭据、交付物查验与复核 |
| `relay-tools.mjs`、`relay-data.*`、`relay-blender.*` | 工具执行、检查和版本保存 |
| `server.mjs`、`public/` | 本机服务、网页和任务历史 |
| `routing.mjs`、`workflow.mjs`、`delivery.mjs` | 分流、执行、审核和返修 |
| `learning.mjs`、`billing.mjs`、`usage-adapters.mjs` | 表现排名、计价和用量采集 |
| `native-clients.mjs`、`*-client.mjs` | 客户端发现与调用 |
| `skills/`、`vscode/` | 文档、图片和编辑器入口 |

项目独立开发，与所列厂商无隶属关系。仓库公开供查看，当前未另行授予开源许可。第三方依赖与客户端适用各自条款，参见 [依赖说明](THIRD_PARTY.md)。

## English quick start

ModelRelay is a local, Chinese-language workbench for assigning tasks to model CLIs, comparing results, reviewing drafts and tracking estimated usage. Bring your own accounts.

1. Install Node.js 22.12+ and run `npm ci --ignore-scripts` in the repository root.
2. Run `npm run demo` and open [offline mode](http://127.0.0.1:41932/). Click **试用本机去重**, then **执行本机步骤** to deduplicate sample lines without any model calls.
3. For real tasks, configure a supported CLI, run `npm run doctor` and start `npm run serve`. Open [the desk](http://127.0.0.1:41931/). Keep it on loopback.
4. Prompts, attachments and prior outputs may be shared with selected providers. Local history can contain plaintext. Never commit account files, keys or task data. Check provider invoices for actual charges.
5. Optionally install the MCP bridge with `npm ci --prefix mcp --ignore-scripts`. Register it with `codex mcp add modelrelay -- node "/absolute/path/to/mcp/index.mjs"`, using your own absolute path. Start a new Codex conversation to use the tools.
6. Enable **本机工具** for a text file, a Python CSV/TSV calculation, a Blender scene, or a local patch for a public GitHub file. The lead can run up to four turns including its final check. Model usage can incur charges. Codex reviews the resulting artifacts in the requesting conversation. For tasks started in the web UI, use **复制验收指令** to hand off a completed task. Keep task IDs, inputs and outputs private.
