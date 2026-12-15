# 持久化模型

[现行架构](../../ARCHITECTURE_DOCUMENTATION.md)说明系统边界；[业务服务](../services/README.md)说明写入入口。本目录定义存储格式，不作为客户端可写字段清单。

- [Note.ts](Note.ts) 保存正文、可选标题、正整数 `revision`、派生任务状态与 embedding metadata。`contentText` 由服务端正文规范化推导；摘要、概念、向量和推荐的状态对应源 revision。普通 Note DTO 由服务层投影，不直接返回向量和内部任务字段。`frostThawedAt`/`frostMelted` 记录时光冰封的本轮消融锚点与已擦层数，服务层投影为 `frostLayers`，擦冰写入不改 `updatedAt`/revision。
- 旧笔记的 `importFingerprint` 只用于同账号重复导入的部分唯一索引，默认不读取，不随正文编辑变化。正常删除后可重新导入。
- [Chat.ts](Chat.ts) 保存显式 `sourceNoteId` 绑定和每条回答的 `sourceSnapshot`（原文、revision、版本时间和图片限制）。单笔记讨论的用户消息可记录由服务端确认的 `noteTurnRequestId`，用于重放同一轮。快照记录该轮实际送入模型的文字，不随后来笔记更新而变化。
- `UserNoteTopicIndex`、`UserNoteTopicWorkerLease`、`UserNoteTopicBackfill` 及 Note 的 `topicIndex*` 字段是已退役话题功能的遗留结构。保留模型不代表仍开放标签写入、话题查询或自动索引；不要据此重新启用 worker。退役响应见 [profileController.ts](../controllers/profileController.ts)。

- [User.ts](User.ts) 的 `noteDiscoveryAccess` 是管理员管理的可选账号权限，默认查询及公开用户 JSON 不投影该字段。显式关闭覆盖开发环境旧的单账号配置。

- [ProactiveQuestionState.ts](ProactiveQuestionState.ts) 按账号唯一保存主动提问租约、扫描版本、有序题组及旧笔记轮换游标。同文档条件更新保护 standalone MongoDB 上的题组发布和反馈。笔记内的主动提问摘要只供调度使用，通过原 revision 条件写入。独立的 `ProactiveQuestionRun` 集合保存运行任务及租约。主动提问会话由账号与题目唯一定位，服务端首答请求指纹用于判断能否重放。
