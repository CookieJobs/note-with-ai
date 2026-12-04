'use client';

import { useState } from 'react';
import styles from '../admin.module.scss';
import StatusFilters from '../ai/StatusFilters';
import TaskIdCell from './TaskIdCell';
import { formatDateTime } from '../lib/presentation';
import { endpoint, reasons, useAgentRead, type Agent, type Page } from '../ai/agents/data';

const statuses = {
  waiting: '等待领取',
  scheduled: '尚未到期',
  running: '执行中',
  expired: '租约到期',
  deferred: '延期 / 重试',
  holding_result: '等待当前结果退出',
};
type QueueStatus = keyof typeof statuses;
type Row = { id: string; owner: string; status: QueueStatus; phase: string; nextAt?: string; pendingAt?: string; leaseUntil?: string; reason?: string };
type Queue = Page<Row> & { counts: Partial<Record<QueueStatus, number>> };

const phases: Record<string, string> = {
  scan: '调度待办', run: '生成任务', queued: '待领取任务', claimed: '已领取任务', provider_started: '模型已派发',
};
const queueReasons: Record<string, string> = {
  ...reasons, no_notes: '暂无笔记', summary_pending: '笔记摘要处理中', context_unavailable: '笔记依据不可用',
};

export default function AdminTaskQueue({ agent, owner, version = 0, className, statusButtons = false }: {
  agent: Agent | 'inspiration'; owner?: string | null; version?: number; className?: string; statusButtons?: boolean;
}) {
  const [state, setState] = useState('');
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const url = endpoint + '/queue?' + new URLSearchParams({
    agent, page: String(page), ...(owner ? { owner } : {}), ...(state ? { state } : {}),
  });
  const { data, error } = useAgentRead<Queue>(url, version + reload, 15_000);
  const filterOptions = (Object.keys(statuses) as QueueStatus[]).filter(key => {
    if (agent === 'inspiration') return ['waiting', 'running', 'expired'].includes(key);
    if (agent === 'note_discovery') return key !== 'holding_result' && key !== 'deferred';
    return true;
  });
  const total = data ? filterOptions.reduce((sum, key) => sum + (data.counts[key] ?? 0), 0) : null;
  function filter(nextState: string) {
    setState(nextState);
    setPage(1);
  }

  return <section className={className} aria-label={agent === 'inspiration' ? '定期灵感队列' : '当前队列'}>
    <div className={styles.panelHeader}>
      <div><h4>{agent === 'inspiration' ? '定期灵感队列' : '当前队列'}</h4>
        <p className={styles.panelDescription}>{agent === 'inspiration'
          ? '显示已创建的灵感研究任务。队列表只反映任务记录。'
          : '显示后台调度待办和未结束的生成任务。切换账号时，队列和数量一起筛选。'}</p></div>
      <button type="button" className={styles.secondaryButton} onClick={() => setReload(n => n + 1)}>刷新队列</button>
    </div>
    {statusButtons && <StatusFilters label="队列状态" value={state} onChange={filter} options={[
      { value: '', label: '全部', count: total },
      ...filterOptions.map(key => ({ value: key, label: statuses[key], count: data ? data.counts[key] ?? 0 : null })),
    ]} />}
    {error && <p role="alert">{error}</p>}
    {!data && !error && <p>正在读取队列…</p>}
    {data && <>
      {!statusButtons && <><dl className={styles.grid}>{filterOptions
        .map(key => <div className={styles.metric} key={key}><dt>{statuses[key]}</dt><dd>{data.counts[key] ?? 0}</dd></div>)}</dl>
      <label>队列状态 <select value={state} onChange={event => filter(event.target.value)}>
        <option value="">全部</option>{filterOptions.map(key => <option key={key} value={key}>{statuses[key]}</option>)}
      </select></label>
      </>}
      {!data.items.length && <p>{Object.values(data.counts).some(Boolean) ? '该筛选下没有任务。' : '当前没有待办或执行中的任务。'}</p>}
      {!!data.items.length && <div className={styles.tableWrap} role="region" aria-label="队列明细表格" tabIndex={0}><table aria-label="队列明细" className={styles.table}>
        <thead><tr><th>任务 ID</th><th>账号</th><th>类型</th><th>状态</th><th>最早可处理时间</th><th>租约到期</th><th>原因</th></tr></thead>
        <tbody>{data.items.map(row => <tr key={row.phase + row.id}>
          <TaskIdCell id={row.id} />
          <td><code>{row.owner}</code></td><td>{phases[row.phase] ?? row.phase}</td><td>{statuses[row.status]}</td>
          <td>{row.nextAt ? formatDateTime(row.nextAt) : '—'}{row.pendingAt && <><br />后续更新 {formatDateTime(row.pendingAt)}</>}</td><td>{row.leaseUntil ? formatDateTime(row.leaseUntil) : '—'}</td>
          <td>{row.reason ? queueReasons[row.reason] ?? row.reason : '—'}</td>
        </tr>)}</tbody>
      </table></div>}
      {(page > 1 || data.hasNext) && <div className={styles.pagination}>
        <button type="button" disabled={page === 1} onClick={() => setPage(n => n - 1)}>上一页队列</button>
        <span>第 {page} 页</span>
        <button type="button" disabled={!data.hasNext || page >= 500} onClick={() => setPage(n => n + 1)}>下一页队列</button>
      </div>}
    </>}
  </section>;
}
