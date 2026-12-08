# AI 与向量配置

更新：2026-10-27。配置字段以 [后端配置校验](../backend/config/index.ts) 为准，示例见 [后端环境模板](../backend/.env.example) 和[Compose](../docker-compose.yml)。不要在文档或前端中存放真实密钥。

## 能力与供应商

| 能力 | 主要配置 | 当前代码默认/边界 |
| --- | --- | --- |
| 对话、拟标题、画像等文字能力 | `DEEPSEEK_API_KEY` | 服务端调用，具体提示和参数由对应服务定义 |
| 语义向量 | `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSION` | `openrouter`、`nvidia/llama-nemotron-embed-vl-1b-v2:free`、2048 |
| OpenRouter 连接 | `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` | 默认 base URL 为 `https://openrouter.ai/api/v1` |
| 兼容 DashScope | `DASHSCOPE_API_KEY`, `EMBEDDING_PROVIDER=dashscope` | 仅明确配置时使用；不因保留兼容代码就假设线上使用它 |
| 灵感研究检索 | `TAVILY_API_KEY` | Tavily 检索配合文字模型；有超时、语言和配额约束 |

这是源码默认，不是供应商可用性、价格或当前生产密钥的保证。供应商支持的模型、维度和用途参数需要在变更前核实。

## 向量用途参数

`EMBEDDING_MODALITY` 控制模式；当前产品主要读取文字。`EMBEDDING_QUERY_INPUT_TYPE` 与 `EMBEDDING_DOCUMENT_INPUT_TYPE` 必须符合所选模型。

配置模块的用途默认值是 `search_query` / `search_document`；根 `.env.example` 为当前 OpenRouter 示例显式写成 `query` / `passage`，后端模板仍保留前者。不要把不同模板的用途值混合照抄，应按具体 provider/model 配对配置。这里只说明差异，不在文档整理时改动运行配置。

模型、provider、dimension 或用途改变后，旧 embedding 可能不兼容。`noteEmbeddingService.ts` 管理 metadata 与当前配置匹配状态；先备份、检查 `/api/health` 的 embedding 覆盖与配置统计，再在隔离环境验证。修复脚本为 `backend/scripts/repair_embeddings.ts`，运行前先读源码，不能在文档整理或普通读取中自动执行全库重算。

## 本地与生产

本地环境文件读取及 `/api` 代理见 [项目说明](../README.md#本地开发)。生产 Compose 注入明确列出的变量；没有列入 Compose 的配置项，不会因为写进根 `.env` 就自动进入容器。变更需要同时核对 Compose 与服务实际环境。

`EMBEDDING_TEST_MODE` 在开发模板里可能为 true；它不是实际生产任务已启用的证据。自动灵感需要用户开关与独立 worker；启动/停用和费用控制见 [部署指南](../deploy/DEPLOY_GUIDE.md)。

产品试用期间默认暂停 Agent 用量配额。笔记发现的小时、每日、手动冷却和展示配额，主动提问的每日次数，单次、每用户及全局金额上限，以及定期灵感的全局每日配额暂停执行。任务仍遵循账号授权、日程和服务商约束。要日后恢复额度，可在环境中显式设置 `AGENT_USAGE_LIMITS_DISABLED=false`，再重启 API 和相应的 Worker。

## 自动发现笔记延续

在「AI → Agent 管理 → 笔记发现 Agent → 配置计费与预算」，所有者可录入生成模型输入、输出及向量模型单价（人民币元／百万 Token）。显式启用额度后，表单才显示每用户每日、全局每日和单次预留上限（人民币元）。表单以部署中的模型为准，模型、供应商和密钥由部署管理。保存后 API 与独立 Worker 共用 MongoDB 中的设置，无需重启。修改前先关闭环境总开关，填好后单独开启。部署更换模型后，需要针对新模型重新确认单价。

首次在后台保存前沿用既有 `NOTE_DISCOVERY_*` 部署配置，默认关闭。硬上限是 3 次模型、8 次工具、12 篇、24000 输入 / 4000 输出 tokens、90 秒。单价核实、真实模型评估和观测定义见[评估说明](note-continuation-evaluation.md)。

本地和生产分别在各自数据库保存试用权限。管理员登录 `/admin/users`，按邮箱定位账号，在用户详情的「笔记发现 Agent」中开放或撤销试用。管理操作使用既有的管理员权限与审计流程，保存权限无需重启。AI 管理页显示服务端执行配置是否就绪，Worker 运行须单独核对。

新账号和未授权的历史账号默认未开放。获得试用权限后可手动检查，自动发现需用户自行开启，已有明确保存的偏好继续生效。早期本地试用配置 `NOTE_DISCOVERY_LOCAL_USER_ID` 仅在开发环境且该账号还没有明确的后台设置时生效。后台明确撤销后不会回退到本地配置。


## 主动提问 Agent

Admin 的「AI → Agent 管理」下，笔记发现和主动提问各有独立页面，可管理各自的生成开关、查看任务和结果。两页都显示共享 Worker 的心跳，所有者可以按条抽查生成内容。「AI → 试用名单」集中处理批量授权，可从名单直达各 Agent 的账号诊断。用户详情页也能快捷调整单个账号的试用权限。变更需要填写原因并记入审计。保存后后台轮询会读取新配置。

免限额时，主动提问使用已配置的模型和 API 密钥直接生成，并记录模型调用结果。开启额度后，主动提问共用笔记发现的计费环境。部署需运行 Compose 的 `note-discovery-worker` 服务。本地开发可在仓库根目录启动同一 Worker 入口：

```bash
cd backend
NODE_ENV=development DOTENV_CONFIG_PATH=../.env node --require dotenv/config ./node_modules/tsx/dist/cli.mjs scripts/run_note_discovery_worker.ts
```

旧环境变量 `PROACTIVE_QUESTION_ENABLED` 和 `PROACTIVE_QUESTION_ACCOUNT_IDS` 仅用于对应后台配置尚未保存时的初始值。明确撤销试用后，该账号退出候选扫描，访客侧也停止读取该账号的准备题。

### 后台任务可见范围

- 「AI → Agent 管理」的当前队列读取调度待办、排队生成任务和租约。按账号查看时，队列明细和数量同时筛选。尚未到期、延期重试、已有题目等待退出和租约到期分别展示。
- 「当前队列」和「最近任务」可复制持久记录的 ID。每次生成运行有独立 ID，历史记录也适用。调度待办显示调度记录的 ID。后台可在 `/api/admin/ai/agents/runs` 或 `/api/admin/ai/agents/queue` 用 `agent` 和 `id` 精确定位。
- 排查主动提问时，在「最近任务」展开「请求诊断」，或通过 `/runs?agent=proactive_question&id=<任务ID>` 读取同一条记录。每次模型调用派发前记录请求 ID、模型和开始时间，结束后记录耗时、送达状态、HTTP 状态及允许记录的错误阶段和代码。同一请求 ID 可关联 AI 用量事件；失败摘要也会带任务 ID 写入 Worker 日志。
- 若 Worker 在回写前中断，详情会保留开始记录并显示「未记录请求结果」。运行状态在发布检查后更新，重复、已有反馈或没有合适题目会显示对应原因。历史任务使用已有原因码。未确认送达或用量仍由原账本处理。诊断仅保留结构化状态，排除请求凭据、原始异常、笔记、提示词和模型响应正文。
- 「系统 → 后台任务」展示定期灵感已持久化的研究队列。任务记录可为空，即使 Worker 正在运行。Worker 活性需要独立心跳，不能由任务数推断。
- 笔记保存后的 AI 富化任务在应用进程内调度。Admin 已有失败记录，跨进程积压及重试等待仍需独立观测。持久的笔记发现对话恢复、未确认费用和失败清理由共享 Worker 检查，它们各自需要专门的恢复状态视图。
