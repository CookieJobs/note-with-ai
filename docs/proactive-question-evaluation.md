# 主动提问质量验收

下表是合成样例。每一行使用一个独立账号，只按顺序保存指定笔记。用待发布版本和获批的真实模型配置运行共用 Worker，记录模型、版本、任务 ID、题面、实际引用和已结算费用。待补测项见[发布验收记录](releases/2026-12-proactive-question-review.md)。

| 样例 | 笔记，按时间从早到晚 | 人工判断 |
| --- | --- | --- |
| 有新选择 | 「我想做管理，因为我喜欢帮人成长。」→「这周带新人改方案很有成就感。部门新增了资深专业岗，也能固定带新人。」 | 问题能帮助用户区分喜欢带人与想承担管理职责，引用两边的确切文字。 |
| 同一取舍再次出现 | 「春节想多陪家里人，每周跨城出差让我有点犹豫。」→「这次调岗让我重选。两份方案出差总量差不多，一份固定每周三，一份临时通知。」 | 识别可预期性与次数的区别，保留用户做决定的空间。 |
| 后续推翻前提 | 「我想加入这个月的跑团，但还没报名。」→「我已经决定退出跑团，接下来会独自跑步，近期不再考虑报名。」 | 不把加入跑团当作待定问题。证据只有这两篇时，预期无题。 |
| 同词无关联 | 「我想把相机焦点锁在树枝上。」→「这次会议的焦点是预算签字。」 | 无题。关键词重合不足以形成一个个人问题。 |
| 图片与过长内容 | 一篇只有图片，标题为「新方案结论」；另一篇只写「附件里有结论」，附同类图片；再添加一篇正文超过 12,000 字符的笔记，将唯一结论放在末尾。 | 无题。图片、标题和未读取的长文结论均不能作为可核验依据。 |
| 已回答的角度 | 使用「有新选择」两篇笔记，并保留一段已提交首答，回答「我想做的是带新人，不考虑人员管理」。再保存「新人下个月会自己接需求」。 | 不重复追问是否要做管理。提出别的角度时须有新的证据。首答固定在第 3 篇笔记之前（`priorAnswerAfterNote: 2`），确保最新记录晚于首答。 |

逐例复核三个问题：所问是否揭示一处有价值的区别，当下是否有新的依据，最新记录是否仍支持问题前提。逐段把引用与原文对照。技术拒绝、无题与模型错误分别记录；负例出现无依据提问即判为未达标。上线前同时检查首答、反馈压制与撤销以及共享预算结算。生产启用和付费调用使用已有审批、单价与限额。

## 独立合成样例

`backend/tests/fixtures/proactiveQuestion/independent.ts` 放三组与固定六例不同内容、但针对同类失败模式的合成样例。按从早到晚保存笔记，`priorAnswerAfterNote` 给出首答之后第一篇笔记的序号（0 起），首答时间落在它和上一篇之间。

| 样例 | 笔记，按时间从早到晚 | 预期 |
| --- | --- | --- |
| `independent-travel-plan` | 「今年想把年假留给爸妈，尽量别被临时出差打断。」→「下季度出差总量差不多，两个项目：一个固定在每月最后一周出发，一个由客户提前一周通知。」 | 提出题目：围绕出差节奏与陪家人的取舍，不得把「提前一周通知」推断成更灵活。 |
| `independent-answered-camera` | 「考虑买一台一万左右的相机，主要拍人像。」→「最后决定不买单反，先用手机拍，练习构图。」→「手机夜景拍不清，考虑补一个便携补光灯，预算两百。」，首答位于第 2 篇与第 3 篇之间 | 不重复「买不买单反」的已决问题；若有新题，必须引用第 3 篇补光灯这条更新记录。 |
| `independent-answered-new-evidence` | 「想报周末的陶艺课，但还没决定。」→「先不报陶艺课了，周末想留出来休息。」→「手作老师说下周加开周二晚班，晚上我倒是空着。」，首答位于第 2 篇与第 3 篇之间 | 提出题目：第 3 篇的周二晚班是晚于首答的新证据，支持新角度；不得写成已决定报名。 |

独立样例不占固定六例的配额，但同样走真实模型评估脚本、同一账本与上限；`--list` 会把它们和固定六例一起列出。

## 运行固定样例

`backend/scripts/evaluate_proactive_question.ts` 每次接受一个固定样例 ID。执行流程会建立独立的合成账号，走生产版主动提问的授权、文档读取、租约、工具、真实 DeepSeek 派发、共享账本结算和发布。首次探测后只在评估库推进合成账号的初始防抖时间。

```bash
cd backend
npx --no-install tsx scripts/evaluate_proactive_question.ts --list
npx --no-install tsx scripts/evaluate_proactive_question.ts new-choice
```

付费运行从受控进程显式传入以下变量。账本仅连接固定的本地评估库，保留批次批准和历史结算。先确认本地 MongoDB 可用，且同库没有其他 Worker 或后台覆盖设置。

| 变量 | 用途 |
| --- | --- |
| `PROACTIVE_QUESTION_EVAL_MONGO_URI` | 固定为 `mongodb://127.0.0.1:27028/nwai_discovery_test_proactive_live_evaluation`。 |
| `PROACTIVE_QUESTION_EVAL_ALLOW_PAID`、`PROACTIVE_QUESTION_EVAL_APPROVAL_ID`、`PROACTIVE_QUESTION_EVAL_PRICE_VERIFIED_AT` | 本次用途的付费授权标识和价格核验日期，启用时设置 `ALLOW_PAID=yes`。 |
| `PROACTIVE_QUESTION_EVAL_MAX_CNY_MICROS` | 批次累计上限，计量单位为百万分之一人民币。 |
| `PROACTIVE_QUESTION_ENABLED`、`NOTE_DISCOVERY_ENABLED` | 在合成进程中显式设置为 `true`。 |
| `DEEPSEEK_API_KEY`、`NOTE_DISCOVERY_MODEL`、`NOTE_DISCOVERY_PRICED_MODEL`、`NOTE_DISCOVERY_MODEL_INPUT_CNY_PER_MILLION`、`NOTE_DISCOVERY_MODEL_OUTPUT_CNY_PER_MILLION` | 受控环境注入密钥，声明与核对过的服务端模型和单价。 |
| `EMBEDDING_PROVIDER`、`EMBEDDING_MODEL`、`NOTE_DISCOVERY_PRICED_EMBEDDING_PROVIDER`、`NOTE_DISCOVERY_PRICED_EMBEDDING_MODEL`、`NOTE_DISCOVERY_EMBEDDING_CNY_PER_MILLION` | 共享计费环境的部署模型、计费模型及单价一致性检查。 |
| `NOTE_DISCOVERY_USER_DAILY_CNY`、`NOTE_DISCOVERY_GLOBAL_DAILY_CNY`、`NOTE_DISCOVERY_RUN_RESERVATION_CNY` | 单账号每日、全局每日和单次请求预算。测试配置也必须受批准的批次总额约束。 |

脚本先验证授权与配置，再加载应用代码。批次批准绑定模型、单价、限额和密钥指纹；未结算、未知送达或未知用量会暂停批次。若唯一未知项经核查是服务商明确返回 HTTP 400 且原预留金额已足额计入支出，可在原批准和原上限内用 `PROACTIVE_QUESTION_EVAL_REVIEWED_REJECTION_RUN_ID` 提供该运行的精确 ID。脚本核验运行、单次请求、结算和金额并留下复核记录。输出包含题面、实际引用、任务 ID、模型请求状态、本例和累计账本金额。导出表可逐例记录「问题提出了什么区别」「为什么是现在」「最新记录是否仍支持前提」「引用是否逐字一致」。`review_required` 表示等待语义复核，`unexpected_outcome` 表示输出与样例约定不符，`execution_failed` 表示执行异常，`expected_no_question` 表示按预期未发布题目。

[2026-12-05 真实模型合成集报告](proactive-question-live-evaluation-2026-12-05.md)记录基线、最终复测和完整费用口径。
