# NoteWithAI 安全部署指南

此发布使用同机 Docker MongoDB（服务名 `mongo`）和 Redis；部署不会清空数据库或 Docker volume。管理员后台仅在 HTTPS 生效后使用，入口为 `https://bloomy16.com/admin`。

## 连接生产服务器（优先 Workbench）

本项目使用本机已登录的阿里云 Workbench CLI 远程执行命令，2026-11-01 已通过此通道完成发布。它不依赖默认 SSH agent 中存在密钥；普通 SSH 的 `Permission denied` 或空 agent 不能作为部署不可用的结论。

| 参数 | 已验证的值 |
| --- | --- |
| CLI | `$HOME/.local/bin/workbench`，也可使用 PATH 中的 `workbench` |
| ECS 实例 | `i-bp1cs8uozat9umdi9i4z` |
| 地域 | `cn-hangzhou` |
| 远端项目目录 | `/root/note-with-ai` |
| 生产站点 | `https://bloomy16.com` |

这些是连接参数，不是认证凭据；基础设施变更后需重新核对并更新。登录信息由本机 Workbench 管理，不复制到文档。先运行只读检查：

```bash
workbench_cli="$(command -v workbench || true)"
if [ -z "$workbench_cli" ]; then
  workbench_cli="$HOME/.local/bin/workbench"
fi
test -x "$workbench_cli"
"$workbench_cli" exec \
  --instance-id i-bp1cs8uozat9umdi9i4z \
  --region cn-hangzhou \
  --output json \
  --command 'set -eu; cd /root/note-with-ai; git rev-parse HEAD; git status --short; docker compose ps --format "{{.Service}} {{.State}}"; curl -fsS -o /dev/null -w "health_http=%{http_code}\n" http://127.0.0.1:3001/api/health' \
  --timeout 55
```

检查返回 JSON 的远端 `exit_code` 和 `stdout`/`stderr`，不能只看本地 CLI 退出码。每次 `exec` 是独立 shell，`cd` 和变量不会跨调用保留；用单引号包住远端命令，避免 `$变量` 或 `$(命令)` 被本机 shell 提前展开。需要动态组合复杂命令时，用 subprocess 参数数组传递，不用字符串拼接 shell 命令。

耗时构建应在权限受限的发布目录中生成当次脚本，以 `nohup` 启动并重定向 stdin、stdout、stderr，保存独立日志和状态文件，再通过后续 `exec` 检查退出状态。CLI 返回进程 PID 只代表启动，不代表构建或部署完成。不要直接重放历史发布脚本。

若 CLI 不可用或认证失败，先查看 `workbench exec --help`、当前安装和既有成功连接记录，确认是安装、云身份、实例权限还是远端命令失败，再报告具体阻塞；不要直接改走未经验证的 SSH，也不要让用户把密码或私钥粘贴到聊天。

## 发布前

在服务器 `/root/note-with-ai/.env` 保留既有业务变量，并设置下列键。密钥只能保存在服务器 `.env`，不要提交、复制到终端记录或发送到聊天：

```dotenv
ALLOWED_ORIGINS=https://bloomy16.com
ADMIN_JWT_SECRET=<independent-random-secret>
ADMIN_JWT_EXPIRES_IN=8h
ADMIN_ENCRYPTION_KEY=<base64-encoded-32-byte-key>
```

生成 `ADMIN_ENCRYPTION_KEY`：`openssl rand -base64 32`。`ADMIN_JWT_SECRET` 必须与普通 `JWT_SECRET` 不同。保留已有的 OpenRouter 和 embedding 变量，因为后台会读取无内容的聚合指标。

## 备份、构建和切换

先创建权限受限、带时间戳的目录，备份当前提交、实际运行镜像、`.env`、`docker-compose.yml` 及 MongoDB archive。给旧镜像保留独立回滚标签并归档校验；发布期间不要清理旧镜像或构建缓存。生产仅从 `main` 发布。先将功能分支合并到 GitHub `main`，拉取 `origin main`，核对本次批准发布的精确 commit；服务器工作区使用 `main`，通过 `git switch main` 与 `git merge --ff-only <批准的精确 commit>` 更新（不盲目合入检查后又变化的远端 HEAD）；不要用 `git reset`，也不要覆盖服务器上已有的 Compose 变量。旧后台发布分支不再作为后续版本的默认发布入口。

工作区版本需要配套的笔记写入与来源对话接口，不能只因前端构建成功就单独切换。先只读检查历史笔记 revision；只有缺失/无效时才在备份和演练后运行已编译的 `node dist/scripts/backfill_note_revisions.js`，已有有效 revision 不重复回填。标签/话题退场的版本不要同时保留旧自动写入实例。

源码、配置、备份和批准提交核对完成后，先构建，再切换。`docker compose config` 可能包含插值后的密钥，只在受控终端核查，不将原始输出贴进日志、文档或聊天：

```bash
docker compose config
docker compose build backend
docker compose build frontend
# 构建和候选检查通过后再切换；构建期间旧服务继续运行。
docker compose up -d --no-deps --no-build backend frontend
docker compose ps
curl -fsS http://127.0.0.1:3001/api/health
```

确认健康检查和容器状态后，仅首次安装的新环境需要创建首位 owner；已有后台账号的日常发布跳过此步。使用已编译的 CLI，而不是 `ts-node`：

```bash
docker compose exec -T \
  -e ADMIN_CREATE_EMAIL='<owner-email>' \
  -e ADMIN_CREATE_DISPLAY_NAME='<owner-display-name>' \
  -e ADMIN_CREATE_PASSWORD='<new-strong-password>' \
  -e ADMIN_CREATE_ROLE=owner \
  backend node dist/scripts/create_admin.js
```

该命令的 provisioning URI 仅在受控终端中显示；立即导入受信任的 TOTP 应用，安全交付密码，并避免在 shell history、日志或 Git 中保留两者。

## HTTPS

先安装 Nginx 和 Certbot。**证书文件尚不存在时，不要直接启用 `deploy/nginx.conf.example` 的 TLS server**；先保留当前可用 HTTP server，或仅配置下面的 HTTP bootstrap server，完成签发后再复制完整模板：

```nginx
server {
    listen 80;
    server_name bloomy16.com;
    location ^~ /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { proxy_pass http://127.0.0.1:3000; }
}
```

```bash
mkdir -p /var/www/certbot
nginx -t && systemctl reload nginx
certbot certonly --webroot -w /var/www/certbot -d bloomy16.com \
  --email '<renewal-contact-email>' --agree-tos --non-interactive
cp deploy/nginx.conf.example /etc/nginx/sites-available/default
nginx -t && systemctl reload nginx
curl -I https://bloomy16.com/admin
```

确认 `certbot renew --dry-run` 成功，并检查系统定时续期服务。

## 回滚

停止前记录并保留正在运行的镜像。若发布失败，按备份记录切回原 commit/配套镜像；只恢复本次确实变更过的配置，优先使用已保留的旧镜像恢复服务，避免临时依赖重新构建。逐项检查 tag、checkout、Compose 命令返回值，并核对前后端实际 image ID 都匹配保留镜像；后端 healthy 不能独自证明前端也回退成功。前端页面、静态资源、公网 API 与未登录权限同样需要复查。

一般代码回滚不恢复数据库，以免抹去发布后的新用户数据；数据库恢复属于另行核实、批准的数据操作。不要执行删除数据卷的清理命令。退回包含旧自动标题/标签的镜像会重新带回已退役语义，不能视为完全兼容当前数据；优先使用带兼容保护的成套修复版本。历史切换脚本只是对应发布证据，不作为未来可直接重放的回滚工具。

## P16＋P17 灵感主动发现（独立验收后才启用）

本功能的历史与保存操作由普通后端提供；定期研究由 `inspiration-worker` 独立进程负责。它属于 `inspiration` profile，普通 `docker compose up -d` 不会启动。用户未主动开启开关时，即使 worker 在运行，也不会调用 DeepSeek 或 Tavily。本节不授权部署，也不包含运营后台上线步骤。

Compose 从服务器项目根目录 `.env` 插值注入 worker 环境；不会自动读取 `backend/.env`，后者也被后端 Docker 构建上下文排除。应在项目根 `.env` 中配置 `DEEPSEEK_API_KEY`、`TAVILY_API_KEY`，或对每条 Compose 命令一致使用明确的 `--env-file`。可按预算调整 `INSPIRATION_AUTO_CONCURRENCY`（默认 2）、`INSPIRATION_AUTO_DAILY_LIMIT`（默认 20）、`INSPIRATION_WORKER_POLL_MS`（默认 60000）。不要把真实密钥写进 Git、截图或聊天。

完成本地整体验收、备份与单独发布批准后，在批准的精确 commit 构建 worker 镜像（`docker compose --profile inspiration build inspiration-worker`）；候选检查通过，确认镜像对应同一业务版本后，才运行 `docker compose --profile inspiration up -d --no-deps --no-build inspiration-worker`。使用自定义环境文件时，两条命令都必须带相同的 `--env-file`。检查 `docker compose --profile inspiration ps`、实际 worker 镜像和只含安全状态码的日志；设置接口显示用户上次检查结果。不能复用未经版本核对的旧 worker 镜像。

如需暂停新的自动研究，先关闭用户开关，或执行 `docker compose --profile inspiration stop inspiration-worker`。已发出的外部请求无法撤回；停掉 worker 不会删除历史灵感。恢复时只处理仍符合频率约束的任务，不补跑停机期间的每一天。

## 笔记自动发现 worker（默认关闭）

发布按本指南核对批准的 `origin/main`、备份与候选构建。API 与 `note-discovery-worker` 服务共用部署配置和 MongoDB；确认模型、向量单价和人民币预算后，使用 `docker compose --profile note-discovery up -d note-discovery-worker` 启动独立 worker。仅启动 worker 不会打开总开关。生产发布时 API 与 worker 须使用同一版本和部署变量。

灰度开放：所有者可在「AI 使用 → 笔记发现 Agent」开启或关闭环境总开关，填写的原因会进入审计。开关保存在 MongoDB 并由 API 和 worker 读取，修改后无需重启。首次没有后台设置时沿用 `NOTE_DISCOVERY_ENABLED`，默认关闭。所有者可在同一张卡片填写模型单价和预算。首次保存前沿用已有的部署单价与预算。账号试用权限在用户详情中单独设置。使用者可自行开启自动发现。验收时分别检查用户入口、独立 worker 进程、手动检查和继续探索。

关闭：通过后台关闭后，API 停止接收新发现任务，worker 取消排队任务并在执行检查点停止处理。已发出的请求可能仍需结算。紧急停机可停止 worker；不要删除预算账本或重置发送未知标记。

恢复：保留 Mongo 账本/租约/run，worker 重启后按过期租约恢复；generation fence 阻止旧进程发布。发送未知保守按预留结算且禁止自动重发；结算或 marker 清理失败留给租约恢复。观察失败类别、reserved/spent 和未知费用，不根据进程已启动声称恢复完成。清理 staging 行由 worker 定期执行，不直接全表删除。

用户清理：当前未发现账户删除 API/service。未来账户删除调用方必须显式调用 `noteDiscoveryApiService.cleanupUser(userId)`，等待幂等清理及恢复链完成；不能声称已接入账户删除。笔记删除/修订另有引用失效链。账本属于财务恢复约束，遵循现有 cleanup 服务语义，不能为了“清理”抹除已发生费用。


## 主动提问灰度（默认关闭）

主动提问与笔记发现共用 `note-discovery-worker`。发布时使用同一批准版本构建 API、前端和 worker。上线验收时核对模型配置、Worker 心跳、两个 Agent 的独立循环状态，以及已批准试用账号的授予状态。试用期默认暂停额度，显式启用额度时还须核对共享计费环境。首次部署可由 `PROACTIVE_QUESTION_ENABLED=false` 与 `PROACTIVE_QUESTION_ACCOUNT_IDS` 设置初始状态，后台保存的总开关与账号授权优先于部署默认值。

所有者在「AI 使用 → Agent 管理」控制主动提问后台生成，账号试用权限可单独授予或撤回。用试用账号核对从新对话打开题目、查看笔记来源、流式发送首答和断线恢复。运营可查看有题访问、去重后的展示题目回答率、反馈和排队/读题延迟；费用按运行记录检查已结算费用与未知用量。扩大试用前运行[真实模型验收](../docs/proactive-question-evaluation.md)。

暂停新增题目时关闭主动提问总开关。要同时收起仍有效的已有题目并阻止新首答，撤回对应账号试用权限。个人设置也可关闭自己的题卡。已发送模型请求仍须结算，已保存的对话继续留在历史。版本回滚按本指南对齐 API、前端和 worker，保留 MongoDB 账本、运行状态和会话记录。
