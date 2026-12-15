# 后端业务服务

系统边界见[现行架构](../../ARCHITECTURE_DOCUMENTATION.md)，存储格式见[模型说明](../models/README.md)。本目录负责业务写入、异步富化和聊天来源的信任边界。

## 笔记列表只读查询

[noteService.getNotesPage](noteService.ts) 仍按当前账号及 `createdAt DESC, _id DESC` 游标分页。可选 `q` 经过 [noteListQueries](noteListQueries.ts) 校验，最多 100 个 Unicode 字符，完整字符串按英文不区分大小写的字面量匹配；正文优先非空 `contentText`，否则回退原 `content`。历史 Markdown 的地址和标记可命中，不搜索 AI 字段；不写库、不做历史迁移。搜索游标绑定关键词，普通列表旧游标继续兼容。

`GET /api/notes/calendar?month=YYYY-MM` 由当前认证身份查询，对北京时间自然月的 `createdAt` 范围聚合，返回 month、timezone、noteCount、recordedDayCount、days（有记录的日期与数量）。聚合显式使用 ObjectId 账号限制；只统计当前仍存在的笔记，不读取已加载分页、不调用模型。静态路由注册在 `/:id` 之前。

验证：`noteListQueries.test.ts`、`noteReadQueries.test.ts`；真实 Mongo 查询测试 `noteReadQueries.mongo.test.ts` 默认跳过，只允许 `NOTE_READ_MONGO_TEST_URI=mongodb://127.0.0.1:27028/nwai_notes_feed_test_<suffix>` 的独立临时测试数据库，测试会清除该数据库，不能指向业务库。

## 旧笔记导入

`POST /api/notes/import` 每次接收一篇，由 [noteImport.ts](noteImport.ts) 校验 expectedUserId、title、text、可选的 date（北京时间 YYYY-MM-DD，不晚于今天）。以当前认证账号为准，预览账号不符则拒绝。服务端生成纯文字段落并调用 NoteUpdateOrchestrator，按原始日期零点设置创建时间，积雪从导入时间重新计时。普通新建接口不接受这些内部字段。

同账号按首次导入的标题、正文和可选日期去重，不覆盖后续编辑，也不对普通笔记做全文查重。唯一索引冲突按账号回读，已导入返回 200 和 duplicate=true，新建返回 201 和 duplicate=false，均携带 noteId。仅首次写入调度富化并记录无正文的 note_imported 事件，避免误计为 note_created。测试见 [noteImport.test.ts](../tests/noteImport.test.ts)。
## 笔记时光冰封

[noteFrost.ts](noteFrost.ts) 按笔记年龄投影最多 5 层积雪，首次为 2/7/21/60/180 天，清空后为 7/14/21/60/180 天。当前层数取本轮应结层数减去已擦层数，全部清空时重置本轮锚点。`POST /api/notes/:id/frost/melt` 经 [noteService.meltNoteFrost](noteService.ts) 按用户及原积雪状态条件更新，并在并发冲突时重新读取后重试。写入只更新积雪字段，保留正文 revision、`updatedAt` 及富化状态。普通 Note DTO 由 [toNoteDto](NoteUpdateOrchestrator.ts) 投影 `frostLayers`。验证入口为 `noteFrost.test.ts`、`noteService.test.ts`。

## 笔记写入与派生任务

- [NoteUpdateOrchestrator.ts](NoteUpdateOrchestrator.ts) 是 Note 正文与标题的核心写入入口，提供 `create`、`update`，负责规范化、revision CAS、派生状态失效及任务安排。标题可空；标签写入返回 `NOTE_TAGS_RETIRED`。
- [noteContentNormalizer.ts](noteContentNormalizer.ts) 从富文本 JSON 推导可信 `contentText`，客户端不能自行指定语义正文。
- [noteEnrichmentScheduler.ts](noteEnrichmentScheduler.ts) 调度进程内、可 drain 的任务；[noteEnrichmentWorker.ts](noteEnrichmentWorker.ts) 仅在源 revision 匹配时写回摘要/概念、embedding 和推荐状态，不修改用户 `updatedAt` 或 revision，也不自动填写标题或标签。
- [noteService.ts](noteService.ts) 提供列表、删除与维护入口，请求 DTO 由 controller 适配后进入核心写模块。[noteEmbeddingService.ts](noteEmbeddingService.ts) 管理向量生成、metadata、修复与统计；[recommendService.ts](recommendService.ts) 管理关联检索和缓存写回。普通 Note DTO 不返回 embedding。

旧数据只有 revision 缺失或无效时才需要幂等回填；先备份和检查，再按[部署指南](../../deploy/DEPLOY_GUIDE.md)运行已编译的维护脚本。不要在普通 GET 或应用启动时批量写库。

`userNoteTopic*` 服务是已退役话题功能的遗留实现。生产入口未启动 topic runtime，话题查询/重试接口返回 410；不要把保留文件当作现行调度能力。

## 聊天来源与提交

[chatService.prepareTurn](chatService.ts) 核对用户拥有的会话和服务端绑定。已绑定会话沿用服务端历史，只接收当前新问题；浏览器不能更换绑定、改写旧回答或提交受信任来源快照。公开保存接口对已绑定历史只允许幂等保存。

[chatNoteContextService.ts](chatNoteContextService.ts) 每轮按 `_id + userId` 读取显式绑定笔记的最新已保存文字，不检索其他笔记、不缓存正文。正文优先 `contentText`，缺失时从 `contentJson` 推导，再兼容旧 `content`。图片仅保留未识别标记，不把地址或 base64 送入文字模型；空正文、纯图片、不可访问或读取失败均明确拒绝。正文上限为 12,000 个 Unicode 字符，完整模型上下文上限为 24,000 字符，超限拒绝，不截断。

静态系统说明与笔记资料、用户/助手历史分开，最新来源放在当前问题之前，旧来源声明不能替代本轮读取结果。模型应自然讨论笔记，不展示或索要内部 JSON 封包。

[chatTurnCommitService.ts](chatTurnCommitService.ts) 将实际回答和来源快照通过服务端路径一起保存，成功后才向浏览器确认 `committed`。可选的会话命名和关联检索共享 3 秒等待预算，超时沿用已有标题与关联，不执行迟到写回；可选步骤不能取代真实提交确认。

单笔记讨论以提交标识重放已保存轮次。首轮只在收到完整回答时创建会话，同次首轮重复提交使用同一服务端 ID。后续轮次验证会话版本，原子追加问题和回答。并发失败可以重试，历史中的快照随原回答保留。

## 模型客户端与日志

[llmService.ts](llmService.ts) 是 DeepSeek 对话、摘要、概念扩展和重排的惰性入口，Note 路径不直接创建 `DeepSeekApiClient`。

[apiClient.ts](../utils/apiClient.ts) 提供通用 HTTP 与 DeepSeek 客户端。DeepSeek 默认最多两次 HTTP 总尝试；流式首响应和空闲等待各 45 秒，总时限 120 秒，仅收到 `[DONE]` 或 `finish_reason=stop/length` 才视为完整结束。流式错误日志限于请求 ID、阶段、错误分类、HTTP 状态、白名单网络原因和耗时。生产环境不记录完整模型响应；其他调试输出保留已有截断限制。

发现列表仅显式 `admit:true` 才初始化/协调调度；`admit:false`（公共 GET 默认）读取最新状态，不派生新生成轮次，真实首次曝光仍保留原有可见性及日上限收据。发现对话明确重试仅接受落库 `failed/CHAT_BUDGET_EXHAUSTED` 且无发送标记、预留、回答或清理标记的上次尝试；`retryOfRequestId` 经服务端验证并确定性派生下一 ID，同一上次失败的并发重试与响应丢失回放只有一个付费胜者。已提交回答优先，运行中及已付费/未知投递不提供重新申请资格。HTTP/SSE 只为确认未发送的预算拒绝公开 `retryEligible/requestId`。

## 主动提问

[proactiveQuestionWorker](proactiveQuestionWorker.ts) 在后台探测已保存文字的变化。[调度模块](proactiveQuestionScheduling.ts) 批量认领账号，按笔记 revision 增量更新内容摘要。[proactiveQuestionRuntime](proactiveQuestionRuntime.ts) 与笔记发现独立轮询，派发前核对账号、租约和启用代数。默认免限额，显式启用额度时按账号本地自然日限制，并使用现有计费版本和预算账本。[历史预留核查](proactiveQuestionAccounting.ts) 复核已进入失败或取消状态却仍挂账的旧预留。

Admin 的 AI 管理页提供生成开关及 Worker 心跳。用户详情页可开放或撤销试用。已有环境变量仅在对应的后台设置尚未保存时生效，初始默认关闭且名单为空。生成依赖服务商配置和后台 Worker。关闭生成开关后，已准备的问题可供仍获试用权限的用户读取。

聊天路由提供只读的 current/evidence 接口。设置和显式反馈另走写接口。首答提交使用 [proactiveQuestionAnswer](proactiveQuestionAnswer.ts)，以唯一会话记录和请求标识提供可重放的持久提交。后续对话追加到已有历史，保留首答的消息标识。验收入口为 `proactiveQuestionStore.test.ts` 和共享账本测试。

Worker 会为题组陆续准备最多四道不同主题的题。选题保留近期笔记作为线索，并按账号游标轮换较早的笔记。题组读取和翻页只使用经过来源及有效期校验的结果。回答或反馈只移除目标题，其余题仍可浏览。

仍有效的旧版备用题和被换下的问题纳入同一题组。旧版仅保存题面的问题仍可用于回答，该轮按无笔记来源的聊天处理。撤销纠正反馈时恢复对应的题，期间已准备的其他题继续可用。
