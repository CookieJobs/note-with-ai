'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronRight, Cpu } from 'lucide-react';
import styles from '../../admin.module.scss';
import ai from '../ai.module.scss';
import { formatDateTime } from '../../lib/presentation';
import type { AdminIdentity } from '../../lib/contracts';
import NoteDiscoveryEnvironmentPanel from '../NoteDiscoveryEnvironmentPanel';
import ProactiveQuestionAdminPanel from '../../components/ProactiveQuestionAdminPanel';
import AgentOperations from './AgentOperations';
import { agentPageHref, endpoint, useAgentRead, type Agent, type Status } from './data';

export default function AgentOverview({ agent, owner }: { agent: Agent; owner: string | null }) {
  const router = useRouter();
  const [version, setVersion] = useState(0);
  const operationsHeading = useRef<HTMLHeadingElement>(null);
  const { data: identity, error: identityError } = useAgentRead<{ admin: AdminIdentity }>('/api/admin/auth/me');
  const { data: status, error: statusError } = useAgentRead<Status>(endpoint + '/status', version, 15_000);
  const canManage = identity?.admin.role === 'owner';
  const current = status?.[agent];
  const lastCheckFailed = current?.loop?.failedAt
    && (!current.loop.completedAt || current.loop.failedAt > current.loop.completedAt);

  useEffect(() => {
    if (!owner) return;
    const heading = operationsHeading.current;
    heading?.focus({ preventScroll: true });
    heading?.closest('section')?.scrollIntoView?.({ block: 'start' });
  }, [agent, owner]);

  return <div className={ai.workspace}>
    {identityError && <p role="alert" className={styles.error}>{identityError}</p>}

    <section id="agent-settings" className={`${ai.section} ${ai.agentSettings}`} aria-labelledby="agent-settings-title">
      <h2 id="agent-settings-title">运行配置</h2>
      <section className={ai.worker} aria-label="共享后台服务">
        <div className={ai.workerSummary}>
          <Cpu size={18} aria-hidden="true" />
          <h3>共享 Worker</h3>
          {status && <span className={`${styles.statusBadge} ${status.worker.online ? styles.statusGood : styles.statusWarning}`}>
            {status.worker.online ? '在线' : '无近期心跳'}
          </span>}
          {status && <span className={styles.muted}>最近心跳 {formatDateTime(status.worker.seenAt)}</span>}
          {!status && !statusError && <span className={styles.muted}>正在读取状态…</span>}
        </div>
        {statusError && <p role="alert" className={styles.error}>{statusError}</p>}
        {status && !status.worker.online && <p className={styles.muted}>部署环境中的 note-discovery-worker 启动后，心跳会自动更新。</p>}
        <details className={ai.workerDetails}>
          <summary>Worker 和 Agent 怎么运行？</summary>
          <p><strong>一个 Worker，两条独立流程。</strong> Worker 是后台执行进程，负责检查有没有任务可以处理。两个 Agent 各自有开关和试用名单，共用计费环境和预算。</p>
          <div className={ai.workerFlows}>
            <section>
              <h4>笔记发现</h4>
              <ol>
                <li>用户手动检查，或开启自动发现后由笔记更新触发检查。</li>
                <li>后台从笔记里找值得延伸的线索，核对依据。</li>
                <li>有合适的发现时，结果出现在「笔记」页。</li>
              </ol>
            </section>
            <section>
              <h4>主动提问</h4>
              <ol>
                <li>后台检查获准账号的笔记是否有待处理的变化。</li>
                <li>Agent 结合笔记准备一道有依据、值得聊的问题。</li>
                <li>题目准备好后，在「AI 对话」的新对话页直接显示。</li>
              </ol>
            </section>
          </div>
          <p>心跳表示 Worker 在线。一次检查结束后可能没有合适结果，可从试用名单进入具体账号的诊断。</p>
        </details>
      </section>
      {agent === 'note_discovery'
        ? <NoteDiscoveryEnvironmentPanel inManagement canManage={canManage} onChanged={() => setVersion(v => v + 1)} />
        : <ProactiveQuestionAdminPanel refreshVersion={version} inManagement canManage={canManage} onChanged={() => setVersion(v => v + 1)} />}
    </section>
    <section id="agent-operations" className={ai.section} aria-labelledby="agent-operations-title">
      <div className={ai.sectionHeading}>
        <h2 id="agent-operations-title" tabIndex={-1} ref={operationsHeading}>运行与结果</h2>
        <div className={ai.operationActions}>
          <a href="#agent-results" className={styles.textLink}>查看生成结果 <ChevronRight size={14} aria-hidden="true" /></a>
        </div>
      </div>
      {current && <dl className={ai.runtimeSummary}>
        <div><dt>生成状态</dt><dd><span className={`${styles.statusBadge} ${current.runnable ? styles.statusGood : current.enabled ? styles.statusWarning : styles.statusNeutral}`}>
          {current.enabled ? (current.runnable ? '已开启' : '配置待就绪') : '已暂停'}
        </span></dd></div>
        <div><dt>试用授权</dt><dd>{current.grantedCount} 人</dd></div>
        <div><dt>最近检查</dt><dd>{formatDateTime(current.loop?.startedAt)}</dd></div>
        <div><dt>最近完成</dt><dd>{formatDateTime(current.loop?.completedAt)}</dd></div>
        <div><dt>最近检查错误</dt><dd>{formatDateTime(current.loop?.failedAt)}</dd></div>
      </dl>}
      {lastCheckFailed && <p role="status" className={styles.error}>最近一次检查失败，可在下方查看任务记录。</p>}
      <AgentOperations key={`${agent}:${owner ?? 'all'}`} agent={agent} owner={owner} canReview={canManage}
        runnable={current?.runnable ?? false} workerOnline={status?.worker.online ?? false}
        onClear={() => router.replace(agentPageHref(agent) + '#agent-operations', { scroll: false })} />
    </section>
  </div>;
}
