# Frame Studio · AI 设计工作台

在一张无限画布上收集参考、讨论方向、生成素材和对比改稿。Frame 把可复用的工序放在创作台，开放式需求交给画布右侧的设计助手。海报、画册、UI、H5、活动策划和空间方案都可以从一句话起步。

[下载 v3.0 预览版源码（含 Dify 编排）](https://github.com/FengLi-AI/AIGC-Frame-Studio/archive/refs/tags/v3.0.0-preview.1.zip) · [单独下载 Dify 应用包](https://github.com/FengLi-AI/AIGC-Frame-Studio/releases/download/v3.0.0-preview.1/Frame-Studio-Agent.ifpkg) · [导入和接入教程](dify/README.md) · [版本说明](https://github.com/FengLi-AI/AIGC-Frame-Studio/releases/tag/v3.0.0-preview.1)

![在画布上引用两张海报，标记第二张的局部色块，请设计助手对比并提出修改意见](frontend/previews/v30-agent.png)

**v3.0 第一阶段预览**　把两张图放进画布，点选图片插入对话，按住 ⌘ 或 Ctrl 点选局部，就能直接问「这块颜色太抢眼，怎么改？」。助手可以查案例、分析资料、跟进修改，并将下一步整理成可确认的出图计划。

**本版边界**　Dify 对话、识图和联网检索会调用你配置的服务。助手计划卡只在模拟模式下执行，确认后回填本机预览，用于检查张数、比例和位置。需要真实出图时，可在创作台或画布中手动调用已配置的生图渠道。

[创作台](frontend/previews/v21-studio.png) · [资产库](frontend/previews/v21-library.png) · [工作流编辑器](frontend/previews/v21-workflow.png) · [后端接口](backend/README.md) · [保留的 v2.1 源码](https://github.com/FengLi-AI/AIGC-Frame-Studio/archive/refs/heads/release/v2.1.zip)

## 使用说明

- **当前形态**　Frame 在本机运行，暂未接入账号系统。点击右上角头像即可切换角色，请保持服务只监听本机地址。
- **如何体验**　按下方步骤启动，无需密钥即可模拟生图、编辑画布。还可以先以普通同事身份申请入库，再切换到设计总监审批。
- **团队正式使用**　需部署共享服务，接入账号登录和权限管理，由管理员为成员分配角色。

## 首次运行

需要 **Python 3.10+、Node.js 和 npm**，推荐 Python 3.12、Node.js 22.18 或更高版本。第一次安装依赖需要联网。下载并解压项目，在项目根目录打开终端。

**macOS 或 Linux**

```bash
bash scripts/start.sh
```

macOS 也可以双击根目录的 `启动-AIGC-Frame-Studio.command`。脚本创建 Python 虚拟环境，安装依赖，在缺少前端构建时自动构建，然后打开 [本机工作台](http://127.0.0.1:8000/)。按 Ctrl+C 停止。端口占用时可用 `AIGC_PORT=8010 bash scripts/start.sh`。

**Windows PowerShell**

```powershell
py -3 -m venv backend\.venv
.\backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build
.\backend\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000
```

启动后打开 [本机工作台](http://127.0.0.1:8000/)。开发时可另开终端执行 `npm --prefix frontend run dev` 使用热更新。

默认使用模拟生图。如需真实生图，切换到「系统管理员」，在「设置 → RunningHub 与服务」中配置并启用生图渠道。真实请求可能消耗积分或订阅额度。提示词优化、分类和连接测试会使用已配置的服务。

## 接入画布设计助手

用普通启动入口即可体验。把 [dify/](dify/) 里的 `Frame-Studio-Agent.ifpkg` 导入你自己的 Dify 工作区，配置 DeepSeek 和 Tavily，发布后创建应用密钥。[图文教程](dify/README.md) 包括模型与工具配置、自部署地址、两张演示海报和验证方法。只用本地工作台时可以跳过这一步。

想分开测试时，macOS 可双击 `启动-Frame-设计助手联调.command`，或在项目根目录运行 `bash 启动-Frame-设计助手联调.command`。联调版监听 `127.0.0.1:8030`，项目、画布和对话单独保存在 `storage/agent-lab/workspace/`。它与使用默认目录的常规入口共用 Dify 应用配置 `storage/agent.json`。

1. 首次接入时由管理员在「设置 → 设计助手」填写已发布的 Frame Chatflow 应用密钥，保存后测试连接。只需启用后端服务 API。应用要接收三个文本变量 `available_templates`、`available_models` 和 `selected_canvas_nodes`，看图和读文档还需要允许文件上传。
2. 打开画布右上角「设计助手」。直接点图可在文字中插入引用，⌘ 或 Ctrl 加单击可标注位置。聊天里的引用可以点回原图。
3. 发送时会将文字、主动添加的图片和文档、引用信息及可用渠道摘要交给 Dify。每轮最多 3 个文件，单张 PNG、JPEG、WebP 最多 10 MiB，PDF、PPTX、UTF-8 TXT 最多 15 MiB。请先确认资料可以发给云端服务。
4. 对话与联网搜索使用所配置服务的额度。计划卡确认后仅在本机生成模拟预览，用于验证任务和画布回填。重置对话会删除当前项目的本机聊天记录、助手附件和会话关联，保留画布与任务。云端记录需在对应服务管理。

内置 WF1 概念生图可用中文向助手提需求，计划卡将画面描述写成英文。手动直接使用 WF1 时，可输入英文，或在后端配置 `AIGC_TRANSLATION_BASE_URL`、`AIGC_TRANSLATION_MODEL` 和按需使用的 `AIGC_TRANSLATION_API_KEY`。未得到可用英文时，真实任务会报 `WF1_ENGLISH_REQUIRED` 并停止，不向 RunningHub 提交。

## 打开就能看的作品

首次创建工作区会从 [内置内容](backend/starter/) 复制 **11 条团队资产、4 个团队风格模板和 4 个可编辑的项目**。风格模板关联相应资产，同一件作品在资产库只占一张卡片。图片、图层、连线和项目配方都保存在本地，启动时不会向渠道发任务。

| 画布项目 | 素材数 | 可以试的操作 |
| --- | ---: | --- |
| 评测 A｜滨海设计周 | 3 | 对照空间灯光与平面方案，切换项目封面 |
| 评测 B｜材料快闪 | 4 | 放大查看画面细节，复用出图参数 |
| v2.1｜蓝线科技馆提案 | 2 | 对比展墙的冷光与木质版本，选中底图继续创作 |
| 评测 C｜海岸巡展 | 5 | 查看多张方案的编排、连线与复制图层 |

![海岸巡展画布，含原图、局部修改结果、素材和导航雷达](frontend/previews/v21-board.png)

[看项目列表](frontend/previews/v21-projects.png) · [看 11 条团队资产](frontend/previews/v21-library.png)

**已有工作区保持原样**，删除示例后重启也不会重新出现。需从空白开始时，首次启动前设置 `AIGC_SEED_EXAMPLES=0`。想单独体验一套全新示例时，用不同目录和端口启动，不要删除旧数据库。

```bash
AIGC_STORAGE_DIR="$PWD/storage/try-v21" AIGC_PORT=8010 bash scripts/start.sh
```

## 三种角色的工作流程

体验时，三个角色共用本机的项目和创作记录。

| 身份 | 常用流程 |
| --- | --- |
| 普通同事 | 写中文需求或选风格模板 → 传参考图、优化提示词 → 看创作记录 → 送入画布或申请入库 |
| 设计总监 | 在审批页看大图、长提示词与参考图 → 调整标签或退回 → 批准团队作品与风格模板。保留原有渠道绑定入口 |
| 系统管理员 | 管理模型和真实模式 → 接入团队工作流 → 选择公开参数并预览 → 发布到创作台和画布 |

## 接入团队自己的工作流

切换到「系统管理员」，打开 **设置 → 工作流绑定 → 新增工作流**。现有工具也可以编辑、更换封面、调整顺序和默认值，或删除。删除保留已生成的图片与画布，内置工具可以恢复预设。自定义配置删除后请用原始工作流文件重新接入。

| 执行渠道 | 管理员准备什么 | 产品保存什么 |
| --- | --- | --- |
| ComfyUI 直连 | 可访问的 ComfyUI 服务和 API 格式 JSON | 节点图、输入映射、固定参数、收图节点 |
| RunningHub 工作流或应用 | 已部署的工作流 ID 或应用 ID，在服务设置中配置团队的 API Key | 目标 ID 和选中的节点映射。可导入 API JSON 辅助选择，也可手填 |

### 第一次接入，试试展板尺寸适配

1. 启动本机 ComfyUI。点击「载入尺寸适配示例」，核对服务地址，默认 `http://127.0.0.1:8188`。也可直接查看[示例 JSON](frontend/public/examples/board-resize.api.json)。
2. 在「设计师参数」确认可调整的原图、宽度、高度、裁切方式。采样方式默认固定。展开某项，可修改中文名称、控件、必填、范围和默认值。
3. 点「预览」核对设计师看到的表单，点「创建工作流」。在创作台工作流工具中展开全部，或在画布选中底图后点「创作」，选择「展板尺寸适配」。
4. 若要验证真实收图，确认已开启真实模式。上传图片，试填 960 × 540。示例使用 `LoadImage → ImageScale → SaveImage`，仅调整已有图片的尺寸和裁切，不需要下载文生图模型。

<details>
<summary>查看完整节点映射与表单配置截图</summary>

![工作流编辑器中的接入方式、节点列表、收图节点与公开参数](frontend/previews/v21-workflow.png)

</details>

### 换成团队的业务工作流

- 从 ComfyUI 导出 [API 格式的工作流](https://github.com/Comfy-Org/ComfyUI/blob/master/script_examples/basic_api_example.py)。导入或粘贴 JSON，按节点编号、名称或输入名筛选。产品只列出能赋值的输入，保留原有连线。图中需要的模型和自定义节点应已安装在执行端。
- 例如将 `6 / text` 绑定到 `prompt`，可用主提示词优化。将 `3 / denoise` 设为范围 0 到 1、步长 0.05 的滑块。还支持上传图片、涂抹遮罩、单行和多行文本、数值、选项与开关。固定值随任务发送，未选的节点保持源工作流设置。
- ComfyUI 直连可选收图节点。默认接受本机回环地址。使用团队服务时，在启动后端前设置 `AIGC_COMFYUI_SERVERS`，多个允许地址以英文逗号分隔。示例为 `AIGC_COMFYUI_SERVERS=https://comfy.example.org bash scripts/start.sh`。服务须支持 [ComfyUI HTTP 接口](https://docs.comfy.org/development/comfyui-server/comms_routes)。当前收取图片，暂不处理视频、音频或网页登录。
- RunningHub 请使用团队自己的工作流 ID、节点编号和字段名。参考 [RunningHub 接入示例](https://www.runninghub.cn/runninghub-api-doc-cn/doc-8287342) 和[内置分支配置](backend/README.md)。请仅导入受信任的工作流，勿在节点、提示词或封面中写密钥。某些出图服务会将节点信息写入原图元数据。

## 开发和数据

- 前端使用 React、TypeScript 和 Vite。后端使用 FastAPI、SQLite 和 Pillow。详见[前端操作与回归](frontend/README.md)和[后端运行指南](backend/README.md)。
- 更新已有代码后，先停止服务，在项目根目录执行 `npm --prefix frontend ci` 和 `npm --prefix frontend run build` 再启动，避免沿用旧版静态文件。
- macOS 可选原生启动器。准备好 Xcode 命令行工具后，退出已有启动器，依次执行 `bash scripts/start.sh --setup-only` 和 `bash scripts/build-v3.sh --all`。双击项目根目录生成的 `Frame Studio.app`，选择 v3.0。旧版本的独立前端包会保留，未安装的版本会置灰。
- `storage/` 存放运行数据、图片、密钥和本机包，已排除在版本控制之外。备份时先停止服务并整体备份，切勿公开上传。示例图和风格参考仅用于产品体验，部分参考图附有[来源记录](frontend/src/data/sampleSources.ts)。商用或再次分发前请核对各素材的使用许可。

## 许可

Frame 自有源代码、配套文档和 Dify 编排按 [MIT 许可](LICENSE) 提供。使用、修改和再分发时请保留版权和许可声明。示例图片、参考素材、第三方插件、模型和服务不在本项目 MIT 授权范围内，各自适用原有条款。
