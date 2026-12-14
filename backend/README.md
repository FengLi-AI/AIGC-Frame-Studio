# Frame Studio 后端

从项目根目录运行 `bash scripts/start.sh`。首次启动需要 Python 3.10+、Node.js、npm 和安装依赖的网络。可在 [API 页面](http://127.0.0.1:8000/docs) 查看请求字段并测试接口。按 Ctrl+C 停止服务。

## v3.0 预览版 · 画布设计助手

按[导入教程](../dify/README.md)发布自己的 Chatflow，在「设置 → 设计助手」保存应用密钥。默认地址是 `https://api.dify.ai/v1`，自部署请在服务进程中先设置 `AIGC_DIFY_BASE_URL`，再在设置中填写相同地址。密钥保存在后端数据目录的 `agent.json`。配置文件含明文密钥，不能随源码分发。

以下路径相对于 `/api/v1`，`{base}` 代表 `/projects/{project_id}/agent`。连接设置和测试要求 `X-Actor-Role: admin`。本机角色仅用于演示，请勿对外公开服务。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /agent/config`、`PUT /agent/config` | 读取脱敏配置或更换 Dify 连接。更换地址需同步更换或清除原密钥 |
| `POST /agent/test` | 检查应用类型、三个输入变量和文件上传开关，模型和工具需再发一轮消息验证 |
| `POST {base}/attachments`、`GET {base}/attachments/{attachment_id}/preview` | 先在本机接收附件，可预览图片。发送消息时才交给 Dify |
| `POST {base}/chat` | 以 SSE 返回阶段状态、校验后的回复和可选计划卡。正常结束收到 `done`，失败收到 `error` |
| `GET {base}/messages`、`POST {base}/reset` | 读取或重置本项目的对话。重置不删除画布、任务或第三方服务记录 |
| `POST {base}/plans/{plan_id}/execute` | 用户确认后复查项目、引用与渠道，原子写入模拟任务。重复确认同一计划返回已提交的任务 |

普通启动入口和隔离联调入口均未开放助手付费执行。助手不会将服务密钥传给模型。聊天内容、发送的文件、引用详情和可用渠道摘要会交给配置的服务处理。对话、计划与任务的联调测试见 [test_agent.py](tests/test_agent.py)。

## v2.1 工作流与示例数据

只有初次创建工作区时才会安装 [starter](starter/) 内置数据。已有的项目、任务与团队库按原数据读取。设置 `AIGC_SEED_EXAMPLES=0` 后首次启动可获得空白工作区。可用 `AIGC_STORAGE_DIR` 隔离不同的测试与生产数据。

以下路径相对于 `/api/v1`。发布、读取配置、修改、删除、恢复均要求明确的 `X-Actor-Role: admin`。本地角色由请求头声明，请保持后端仅在可信网络内可用。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /templates` | 列出可用表单。只包含开放字段，隐藏完整节点图、直连服务地址和固定参数 |
| `POST /templates` | 新增自定义工作流，传入 `WorkflowSpec` |
| `GET /templates/{id}/definition` | 管理员读取完整定义和修订号 |
| `PUT /templates/{id}` | 带当前 `revision` 保存。仅改内置名称或简介时可用 `preserve` 保留原路由 |
| `DELETE /templates/{id}?revision=…` | 下架入口并移除自定义配置，历史任务和图像仍保留 |
| `POST /templates/{id}/restore` | 恢复内置工作流。仍在用的工作流需在查询参数中传入当前 `revision` |

`WorkflowSpec` 包含名称、分类、说明、封面、执行渠道、目标和表单。每项参数都用 `key` 对应任务输入，用 `nodeId` 与 `fieldName` 指向一个节点输入。`visible=false` 使用后端固定值。提交时服务端会复查必填项、范围、步长和选项。修订号冲突会返回 409，请刷新表单后重新核对。任务可通过 `expected_route` 同时指定执行模式、目标和表单修订号。

- `runninghub_workflow` 和 `runninghub_webapp` 的 `target` 分别为工作流 ID 和应用 ID。使用已配置的 RunningHub 服务发送节点参数。
- `comfyui` 的 `target` 是服务根地址，`graph` 为 API 格式的节点图。`output_node` 指定收图节点，留空时优先收取正式输出。回环服务可直接连接，其他根地址请在启动前用 `AIGC_COMFYUI_SERVERS` 登记，多个地址以英文逗号分隔。不会向直连服务传递 RunningHub 凭据。服务端在 `/upload/image` 上传所需文件，向 `/prompt` 提交，在 `/history/{prompt_id}` 查询结果，经 `/view` 下载图片。
- 请只导入已检查的工作流。原图可能携带生成参数。直连服务若未返回排队回执，请先检查该服务的任务记录，避免重复提交。可参考[完整操作步骤](../README.md)和[尺寸适配示例](../frontend/public/examples/board-resize.api.json)。

## 亲手跑通第一张演示图

默认使用本地 Mock。以下操作均可在接口页点击 **Try it out** 和 **Execute** 完成。

1. 用 `POST /api/v1/projects` 创建项目，例如提交 `{"name":"我的展厅"}`，复制响应里的 `data.id`。
2. 用 `POST /api/v1/tasks` 提交下面的请求，将 `project_id` 替换为刚复制的值。每次新的生成操作用一个新的 `client_request_id`，网络中断后重试同一次操作时复用原值。
3. 用 `GET /api/v1/tasks/{task_id}` 查询返回的任务 ID。约 2～3 秒后看到 `succeeded`，把 `data.output_assets[0].url` 拼到 `http://127.0.0.1:8000` 后打开即可看图。再次提交同一请求号会返回同一个任务。

```json
{
  "client_request_id": "demo-first-image",
  "project_id": "替换为项目 ID",
  "template_id": "concept_generate",
  "inputs": {"prompt": "自然光下的极简展厅", "aspect_ratio": "16:10", "batch_size": 2}
}
```

带图模板先通过 `POST /api/v1/assets/upload` 上传素材，将返回的 ID 填入模板指定的 `base_image_asset_id` 或 `style_image_asset_id`。本地演示图带有 MOCK PREVIEW 标记。

## 前后端联调

默认 API 地址为 `http://127.0.0.1:8000/api/v1`。Vite 使用 `localhost:5173` 或 `127.0.0.1:5173` 均可跨域访问。OpenAPI 契约可从 `/openapi.json` 获取。列表接口的 `data` 是数组，素材文件接口直接返回图片字节。

- `GET /templates` 默认返回四个内置工作流，随后可由管理员增减。`ui_schema.fields[].key` 对应任务 `inputs`，包含控件类型、中文标签、选项、默认值和必填条件。
- `POST /tasks` 先返回已入库的任务。前端可以每两秒查询任务，刷新时通过 `GET /projects/{project_id}/tasks` 恢复。`execution_mode` 是该任务实际使用的模式，`inputs` 是提交原值，`effective_inputs` 包含当次实际采用的默认值。SQLite 保留节点绑定快照、父素材和远端任务号。
- `PUT /projects/{project_id}/canvas` 带上上次读取的 `expected_revision`。遇到 HTTP 409 时应重新取得画布并处理冲突。已有节点或连线时清空整幅画布也会返回 409。
- 原图、遮罩和成图分别保存在项目根目录的 `storage/uploads/`、`storage/masks/` 和 `storage/outputs/`。任务、项目、素材信息和模板映射保存在 `storage/app.db`，RunningHub 的站点、全局 Mock 开关和 RunningHub 密钥保存在 `storage/config.json`。商业渠道及其各自的密钥保存在 SQLite 的 `model_endpoints` 表中。`AIGC_STORAGE_DIR` 可以指定独立的存储目录。一份目录同时由一个后端进程使用。

## 用四个模板调用七个 RunningHub 工作流

打开设置页，保存有工作流访问权限的 RunningHub API Key，关闭全局 Mock，在生成面板使用模板默认路由。首次试跑可选「概念灵感生成」，只填一句中文描述，生成张数选 1。任务详情中的 `execution_mode` 应为 `runninghub_workflow`，`workflow_code` 应为 `WF1`；`runninghub_id` 是工作流 ID，`remote_task_id` 是这一次运行的远端任务号。

| 前台模板 | 输入与路由 |
| --- | --- |
| 概念灵感 | 只填描述走 WF1，支持四档画幅和 1～4 张。添加参考图走 WF1B，可调重绘幅度 0.35～0.85。 |
| 平面素材与 Icon | WF2 将主体描述与所选风格拼入固定透明 PNG 提示词。已登记的画幅选项是 `1:1 (Square)`。 |
| 白模转效果图 | 上传白模与风格参考图，填写设计要求。`engine=commercial` 走 RunningHub 内的 WF3A，可选 1K、2K；`engine=opensource` 走 WF3B，可调风格参考强度。 |
| 效果图优化与局部调整 | `mode=edit` 走 WF4A，用文字指定原图中要修改的区域。`mode=upscale` 走 WF4B，选择 2048 或 3840。WF4A 的输入为原图与文字指令，涂抹遮罩属于其他支持遮罩的绑定方式。 |

WF1 的画幅对应工作流登记的实际像素。`16:10` → 1280×768，`1:1` → 1024×1024，`3:4` → 896×1152，`9:16` → 768×1344。每个新任务生成一个随机正整数种子。任务详情的 `inputs` 保留原始提交，`effective_inputs` 可查实际种子和分支参数，`submitted_prompt` 可查发给工作流的最终提示词。用同一 `client_request_id` 重试会得到原任务。可在本地 `storage/workflow_ids.json`（或环境变量 `AIGC_WORKFLOW_ID_WF1` 等）配置私有工作流 ID。

**可选的中译英**仅用于 WF1、WF1B、WF3B。需要自动翻译时，在启动后端的环境中设置以下变量，然后启动服务。翻译渠道应提供兼容 OpenAI 的 Chat Completions 文字接口。

| 环境变量 | 作用 |
| --- | --- |
| `AIGC_TRANSLATION_BASE_URL` | 翻译服务的 API 根地址，如本地服务 `http://127.0.0.1:1234/v1` |
| `AIGC_TRANSLATION_MODEL` | 服务商提供的文字模型名 |
| `AIGC_TRANSLATION_API_KEY` | 翻译渠道的专用密钥，本地免鉴权服务可留空 |

英文输入直接使用原文。内置 WF1 概念生图在提交前检查场景描述，未配置翻译、服务失败或翻译结果仍不符合要求时，会以 `WF1_ENGLISH_REQUIRED` 停止该次中文请求，避免向 RunningHub 误提交。此检查无法保证画面语义或文字排版准确。WF1B 和 WF3B 在翻译失败时沿用原提示词。WF3A 接收中文，由工作流内部的翻译节点处理。

**兼容旧版绑定** 支持未启用节点编辑器的内置工作流，使用 `PUT /api/v1/templates/{template_id}/binding`。已有的自定义 RunningHub 或商业模型绑定在升级时保留。`GET /api/v1/templates` 返回的 `builtin_routing` 表示是否使用预设，`workflow_ids` 列出该预设的全部分支。要恢复某个模板的预设，提交 `runninghub_workflow`、该模板的主工作流 ID（WF1、WF2、WF3A 或 WF4A）及空的 `field_mappings`。

## 通过商业模型生成图片（v1.1）

在前端设置页填写渠道地址、密钥和上游模型名。也可以用 `PUT /api/v1/models/{model_id}` 新建或编辑渠道，再用 `GET /api/v1/models` 查看脱敏配置。四个内置渠道初始均未配置，自定义渠道可在解除模板绑定、结束生成任务后删除。

| 渠道协议 | 如何传入参考图 | 上游生图入口 |
| --- | --- | --- |
| `openai_images` | 无图时发送生成请求，有图时以 multipart 上传原图或参考图 | `images/generations`、`images/edits` |
| `openai_chat_image` | 将文字与图片数据 URL 放入同一条多模态消息 | `chat/completions` |
| `gemini_native` | 将文字与图片字节放入请求的 `parts` | `models/{model_name}:generateContent` |

渠道地址填到 API 版本层，例如 OpenAI 兼容中转站的 `https://你的站点/v1`。Nano Banana 与 FLUX 的中转地址由你填写。请用渠道服务商实际提供的模型名。更换站点时需一并填写对应密钥；同一站点内修改展示名称等设置可省略密钥。

**测试连接**（`POST /api/v1/models/{model_id}/test`）只读取模型信息。若中转站未开放模型信息接口，这一步可能失败；实际生图、出图质量和计费需要单独验证。

**选择渠道**时，全局 Mock 优先。关闭 Mock 后，普通模板中任务请求的 `model_id` 优先于模板绑定。节点编辑器管理的工作流禁止覆盖执行渠道。也可以对模板保存 `{"execution_mode":"model_api","model_id":"gpt_image"}`，前端原有的 `runninghub_id` 写法同样有效。商业渠道使用自己的密钥，可独立于 RunningHub 使用。渠道的 `enabled` 控制自由生成列表，隐藏渠道后，已有模板绑定仍可使用它。

**带参考图生成**时，先上传素材，再把素材 ID 传入 `inputs.style_image_asset_id` 或 `inputs.base_image_asset_id`。关闭了参考图能力的渠道会在生成前提示。生成结果通过任务的 `output_assets[].url` 读取；上游返回临时 URL 或 base64 均转存为本地图片。发生断线时，前端应继续用原 `client_request_id` 查询或重试，避免将同一次操作提交为新的付费任务。

Seedream 3.0 文生图预设只接受单张文生图请求。需要局部遮罩编辑时，选择支持遮罩的 Images 渠道。Gemini 原生渠道会在一次请求中说明期望张数，最终保存模型实际返回的所有成图。[火山引擎图像生成文档](https://docs.volcengine.com/docs/lake-ai-service/image-generation-seed-ream-series-models?lang=zh) · [Gemini 图像生成文档](https://ai.google.dev/gemini-api/docs/image-generation)

## 本地开发和测试

在 `backend/` 目录运行以下命令。首次使用时先用 Python 3.10 或以上版本执行 `python3 -m venv .venv`；启动脚本已创建环境时可直接使用它。

```sh
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

自动化测试使用各自独立的临时数据库和素材目录。RunningHub 部分通过模拟 HTTP 响应验证请求参数、状态转换、异常处理与多图转存。以账号实际扣费、节点映射生效和生成质量为目标的验证需用真实工作流完成。
