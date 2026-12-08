'use client';

import { useState } from 'react';
import styles from '../../admin.module.scss';
import ai from '../ai.module.scss';
import AdminTaskQueue from '../../components/AdminTaskQueue';
import ReasonDialog from '../../components/ReasonDialog';
import TaskIdCell from '../../components/TaskIdCell';
import StatusFilters from '../StatusFilters';
import { adminPost } from '../../lib/adminApi';
import { formatDateTime as formatDate } from '../../lib/presentation';
import { agentNames, endpoint, reasons, runLabels, useAgentRead, type Agent, type Diagnostics, type Page, type ProviderCall, type Result, type ResultKind, type Review, type Run } from './data';

const taskStatusOptions = [
  { value: '', label: '全部' },
  ...['queued', 'running', 'completed', 'no_result', 'failed', 'cancelled'].map(value => ({ value, label: runLabels[value] })),
];

const resultStatusStyles: Record<string, string> = {
  ready: styles.statusGood,
  current: styles.statusGood,
  answered: styles.statusGood,
};

const requestPhases: Record<string, string> = {
  dns: 'DNS 解析', connect: '连接', tls: 'TLS 握手', timeout: '超时', cancelled: '取消',
  transport: '传输', http: 'HTTP 响应', response: '模型响应解析', dispatch: '请求派发',
};
const deliveryLabels: Record<string, string> = {
  not_sent: '未发送', delivery_unknown: '未确认是否送达', response_received: '已收到响应',
};

function ProviderCalls({ calls, status }: { calls: ProviderCall[]; status: string }) {
  return <details className={ai.requestDiagnostics}>
    <summary>请求诊断（{calls.length}）</summary>
    <ol>{calls.map(call => <li key={call.requestId}>
      <div>{call.model} · {formatDate(call.startedAt)}{call.durationMs != null && <> · {call.durationMs} ms</>}</div>
      <div>{call.delivery ? deliveryLabels[call.delivery] ?? call.delivery : status === 'running' ? '等待请求结果' : '未记录请求结果'}
        {call.phase && <> · {requestPhases[call.phase] ?? call.phase}</>}
        {call.httpStatus != null && <> · HTTP {call.httpStatus}</>}
        {call.code && <> · <code>{call.code}</code></>}
      </div>
      <div>请求 ID <code>{call.requestId}</code></div>
    </li>)}</ol>
  </details>;
}

function PageControls({ page, hasNext, move, label }: { page: number; hasNext?: boolean; move: (value: number) => void; label: string }) {
  if (page === 1 && !hasNext) return null;
  return <div className={styles.pagination}>
    <span>第 {page} 页</span>
    <button type="button" disabled={page === 1} onClick={() => move(page - 1)}>上一页{label}</button>
    <button type="button" disabled={!hasNext || page >= 500} onClick={() => move(page + 1)}>下一页{label}</button>
  </div>;
}

export default function AgentOperations({ agent, owner, canReview, runnable, workerOnline, onClear }: {
  agent: Agent; owner: string | null; canReview: boolean; runnable: boolean; workerOnline: boolean; onClear: () => void;
}) {
  const [version, setVersion] = useState(0);
  const [runPage, setRunPage] = useState(1);
  const [resultPage, setResultPage] = useState(1);
  const [status, setStatus] = useState('');
  const [questionKind, setQuestionKind] = useState<'current' | 'answered'>('current');
  const [selected, setSelected] = useState<Result | null>(null);
  const [content, setContent] = useState<Review | null>(null);
  const kind: ResultKind = agent === 'note_discovery' ? 'discovery' : questionKind;
  const accountFilter = owner ? { owner } : {};
  const runList = useAgentRead<Page<Run>>(`${endpoint}/runs?${new URLSearchParams({ agent, page: String(runPage), ...accountFilter, ...(status ? { status } : {}) })}`, version);
  const resultList = useAgentRead<Page<Result>>(`${endpoint}/results?${new URLSearchParams({ kind, page: String(resultPage), ...accountFilter })}`, version);
  const { data: diagnose, error: diagnoseError } = useAgentRead<Diagnostics>(owner ? `${endpoint}/diagnostics?agent=${agent}&owner=${owner}` : null, version);
  const metrics = useAgentRead<Record<string, number | null>>(`${endpoint}/metrics?agent=${agent}`, version);
  const label = agentNames[agent];
  let diagnosis = '';
  if (diagnose) {
    if (!diagnose.eligible) diagnosis = '未获有效试用资格';
    else if (diagnose.hasCandidate) diagnosis = '存在待展示候选结果';
    else if (!runnable) diagnosis = '生成配置未就绪';
    else if (!workerOnline) diagnosis = '后台服务无近期心跳';
    else if (!diagnose.automaticEnabled) diagnosis = agent === 'note_discovery' ? '用户可手动检查，自动检查关闭' : '用户已关闭主动提问';
    else if (diagnose.deferredReason && diagnose.deferredReason in reasons) diagnosis = reasons[diagnose.deferredReason];
    else if (diagnose.lastOutcome === 'failed' && !diagnose.nextCheckAt) diagnosis = '上次检查失败，已结束重试';
    else if (diagnose.failureCount > 0) diagnosis = '上次失败，等待重试';
    else if (diagnose.nextCheckAt) diagnosis = '等待检查';
    else if (diagnose.lastOutcome === 'no_result' || diagnose.last?.status === 'no_result') diagnosis = '上次检查没有合适结果';
    else if (!diagnose.inspected) diagnosis = '等待首次检查';
    else diagnosis = '当前没有可展示的结果';
  }

  return <>
    <section className={`${styles.panel} ${ai.panel}`} aria-label={`${label}运行详情`}>
      <div className={ai.sectionHeading}>
        <h3 className={styles.panelTitle}>{label}运行详情</h3>
        <button type="button" className={styles.secondaryButton} onClick={() => setVersion(v => v + 1)}>刷新运行详情</button>
      </div>
      {owner && <div className={ai.inlineNotice}>
        <div className={ai.sectionHeading}><span>筛选账号 <code>{owner}</code></span><button type="button" className={styles.secondaryButton} onClick={onClear}>取消账号筛选</button></div>
        {diagnoseError && <p role="alert">{diagnoseError}</p>}
        {!diagnose && !diagnoseError && <p className={styles.muted}>正在读取账号状态…</p>}
        {diagnosis && <p role="status">{diagnosis}。{diagnose?.nextCheckAt ? `预计下次检查 ${formatDate(diagnose.nextCheckAt)}。` : ''}
          {diagnose?.last ? `最近任务 ${runLabels[diagnose.last.status] ?? diagnose.last.status}。` : ''}</p>}
      </div>}
      <div className={ai.operationBlock}>
        <h4>近 7 天结果</h4>
        {metrics.error && <p role="alert">{metrics.error}</p>}
        {!metrics.data && !metrics.error && <p>正在读取统计…</p>}
        {metrics.data && <dl className={ai.metricStrip}>{(agent === 'note_discovery'
          ? [['prepared', '已准备'], ['displayed', '已展示'], ['continued', '已继续'], ['saved', '已保存']]
          : [['prepared', '已准备'], ['noResult', '无合适题目'], ['suppressed', '发布前拦下'], ['visits', '新对话访问'],
            ['readyVisits', '有题的访问'], ['visitsWithoutMaterial', '无材料访问'], ['displayed', '实际展示访问'],
            ['answered', '已回答'], ['corrected', '前提不对'], ['resolved', '已想清楚']]).map(([key, text]) =>
          <div key={key}><dt>{text}</dt><dd>{metrics.data?.[key] ?? 0}</dd></div>)}</dl>}
        <p className={styles.panelDescription}>{agent === 'note_discovery'
          ? '继续和保存统计近 7 天创建的发现。' : '有题率按新对话访问计算。展示后回答率按近 7 天展示过的题去重，以该题展示后存在已保存首答为准。'}</p>
        {agent === 'proactive_question' && metrics.data && <p className={styles.panelDescription}>
          有题率 {metrics.data.visits ? `${(100 * (metrics.data.readyVisits ?? 0) / metrics.data.visits).toFixed(1)}%` : '暂无数据'}
          {' · '}展示后回答率 {metrics.data.exposedQuestions ? `${(100 * (metrics.data.answeredExposedQuestions ?? 0) / metrics.data.exposedQuestions).toFixed(1)}%` : '暂无数据'}
          {' · '}平均排队 {metrics.data.meanQueueMs == null ? '暂无数据' : `${Math.round(metrics.data.meanQueueMs)} ms`}
          {' · '}平均读题 {metrics.data.meanReadMs == null ? '暂无数据' : `${Math.round(metrics.data.meanReadMs)} ms`}
        </p>}
      </div>

      <AdminTaskQueue agent={agent} owner={owner} version={version} className={`${ai.operationBlock} ${ai.queue}`} statusButtons />

      <div className={ai.operationBlock}>
        <h4>最近任务</h4>
        <StatusFilters label="任务状态" value={status} options={taskStatusOptions}
          onChange={nextStatus => { setStatus(nextStatus); setRunPage(1); }} />
        {runList.error && <p role="alert">{runList.error}</p>}
        {!runList.data && !runList.error && <p>正在读取任务…</p>}
        {runList.data && !runList.data.items.length && <p>没有符合条件的任务。</p>}
        {!!runList.data?.items.length && <div className={styles.tableWrap} role="region" aria-label="最近任务表格" tabIndex={0}><table aria-label="最近任务" className={styles.table}>
          <thead><tr><th>任务 ID</th><th>账号</th><th>创建时间</th><th>开始 / 结束</th><th>状态</th><th>原因</th><th>已知费用</th></tr></thead>
          <tbody>{runList.data.items.map(run => <tr key={run.id}><TaskIdCell id={run.id} /><td><code>{run.owner}</code></td>
            <td>{formatDate(run.createdAt)}</td><td>{formatDate(run.startedAt)} / {formatDate(run.finishedAt)}</td>
            <td>{runLabels[run.status] ?? run.status}</td><td>{run.failure ? reasons[run.failure] ?? run.failure : '—'}
              {!!run.providerCalls?.length && <ProviderCalls calls={run.providerCalls} status={run.status} />}
            </td>
            <td>{run.costMicros == null ? '未知' : `¥${run.costMicros / 1_000_000}`}</td></tr>)}</tbody>
        </table></div>}
        <PageControls page={runPage} hasNext={runList.data?.hasNext} move={setRunPage} label="任务" />
      </div>
    </section>

    <section id="agent-results" className={`${styles.panel} ${ai.panel} ${ai.section}`} aria-label={`${label}生成结果`}>
      <div className={ai.sectionHeading}>
        <h3 className={styles.panelTitle}>{label}生成结果</h3>
        {agent === 'proactive_question' && <label className={ai.inlineField}>结果范围 <select value={questionKind} onChange={e => {
          setQuestionKind(e.target.value === 'answered' ? 'answered' : 'current'); setResultPage(1); setContent(null);
        }}><option value="current">当前题目</option><option value="answered">已回答的开场</option></select></label>}
      </div>
      {resultList.error && <p role="alert">{resultList.error}</p>}
      {!resultList.data && !resultList.error && <p>正在读取结果…</p>}
      {resultList.data && !resultList.data.items.length && <p>没有可列出的结果。</p>}
      {!!resultList.data?.items.length && <div className={styles.tableWrap}>
        <table role="table" aria-label="生成结果" className={`${styles.table} ${ai.stackedTable} ${ai.resultTable}`}>
          <thead role="rowgroup"><tr role="row">
            <th role="columnheader">账号</th><th role="columnheader">记录时间</th><th role="columnheader">状态</th>
            {canReview && <th role="columnheader" className={ai.resultAction}>抽查</th>}
          </tr></thead>
          <tbody role="rowgroup">{resultList.data.items.map(row => <tr role="row" key={row.id}>
            <td role="cell" className={ai.resultAccount}><span className={ai.mobileLabel} aria-hidden="true">账号</span><code>{row.owner}</code></td>
            <td role="cell"><span className={ai.mobileLabel} aria-hidden="true">记录时间</span>{row.at ? formatDate(row.at) : row.expiresAt ? `有效至 ${formatDate(row.expiresAt)}` : '—'}</td>
            <td role="cell"><span className={ai.mobileLabel} aria-hidden="true">状态</span>
              <span className={`${styles.statusBadge} ${resultStatusStyles[row.status] ?? styles.statusNeutral}`}>{runLabels[row.status] ?? row.status}</span>
            </td>
            {canReview && <td role="cell" className={ai.resultAction}>
              <button type="button" className={ai.reviewAction} onClick={() => { setContent(null); setSelected(row); }}>抽查内容</button>
            </td>}
          </tr>)}</tbody>
        </table>
      </div>}
      <PageControls page={resultPage} hasNext={resultList.data?.hasNext} move={value => { setResultPage(value); setContent(null); }} label="结果" />
      {selected && <ReasonDialog title="抽查生成内容" onClose={() => setSelected(null)} onSubmit={async reason => {
        const result = await adminPost<Review>(endpoint + '/review', { kind, id: selected.id, owner: selected.owner, reason });
        setSelected(null);
        setContent(result);
      }} />}
      {content && <section aria-label="已授权查看的生成内容" className={ai.inlineNotice}>
        <div className={ai.sectionHeading}><h4>{content.title}</h4>
          <button className={styles.secondaryButton} type="button" onClick={() => setContent(null)}>关闭抽查</button></div>
        {content.checkedSourceCount !== undefined && <p className={styles.panelDescription}>检查了 {content.checkedSourceCount} 篇搜索匹配的笔记</p>}
        {content.paragraphs.map((paragraph, index) => <p key={index} className={ai.reviewText}>{paragraph}</p>)}
      </section>}
    </section>
  </>;
}
