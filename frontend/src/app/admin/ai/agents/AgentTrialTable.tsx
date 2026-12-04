'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import ReasonDialog from '../../components/ReasonDialog';
import styles from '../../admin.module.scss';
import ai from '../ai.module.scss';
import { adminPost } from '../../lib/adminApi';
import type { AdminIdentity } from '../../lib/contracts';
import { agentNames, agentPageHref, endpoint, useAgentRead, type Account, type Agent, type BulkResult, type Page } from './data';

const agents = Object.keys(agentNames) as Agent[];
const outcomes: Record<string, string> = { updated: '已更新', unchanged: '无需修改', failed: '未生效', unconfirmed: '待确认' };

export default function AgentTrialTable({ query, granted, page }: {
  query: string; granted: Agent | ''; page: number;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState(query);
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [targets, setTargets] = useState<Agent[]>([]);
  const [enable, setEnable] = useState(false);
  const [action, setAction] = useState<boolean | null>(null);
  const [result, setResult] = useState<BulkResult | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const { data: identity, error: identityError } = useAgentRead<{ admin: AdminIdentity }>('/api/admin/auth/me');
  const canEnable = identity?.admin.role === 'owner';
  const canWrite = canEnable || identity?.admin.role === 'operator';
  const { data, error } = useAgentRead<Page<Account>>(
    `${endpoint}/accounts?${new URLSearchParams({ q: query, page: String(page), ...(granted ? { granted } : {}) })}`, version);
  const chosen = (data?.items ?? []).filter(row => selected.includes(row.id));
  function navigate(next: { query: string; granted: string; page: number }) {
    const params = new URLSearchParams();
    if (next.query) params.set('q', next.query);
    if (next.granted) params.set('granted', next.granted);
    if (next.page > 1) params.set('page', String(next.page));
    setSelected([]);
    setResult(null);
    router.replace('/admin/ai/trials' + (params.size ? '?' + params.toString() : ''), { scroll: false });
  }
  function begin(value: boolean) {
    setEnable(false);
    setAction(value);
    setNames(Object.fromEntries(chosen.map(row => [row.id, row.username || row.maskedEmail])));
  }
  return <section id="agent-trials" className={ai.section} aria-label="试用名单">
    <div className={`${styles.panel} ${ai.panel}`}>
      {identityError && <p role="alert" className={styles.error}>{identityError}</p>}
      <form className={ai.trialFilters} onSubmit={event => { event.preventDefault(); navigate({ query: draft.trim(), granted, page: 1 }); }}>
        <div className={ai.searchBox}>
          <label className={styles.field}>搜索用户 <input maxLength={120} value={draft} onChange={e => setDraft(e.target.value)} placeholder="用户名、邮箱或账号 ID" /></label>
          <button className={styles.secondaryButton} type="submit">搜索</button>
        </div>
        <label className={styles.field}>授权筛选 <select value={granted} onChange={e => navigate({ query, granted: e.target.value, page: 1 })}>
          <option value="">所有用户</option>
          {agents.map(agent => <option key={agent} value={agent}>已开放{agentNames[agent]}</option>)}
        </select></label>
      </form>
      {canWrite && <div className={ai.bulkActions}>
        <span className={ai.selectionCount} aria-live="polite">已选 {chosen.length} 人</span>
        <div className={ai.bulkTargets} role="group" aria-label="批量授权范围">
          {agents.map(agent => <label key={agent}><input type="checkbox" checked={targets.includes(agent)}
            onChange={event => setTargets(current => event.target.checked ? [...current, agent] : current.filter(item => item !== agent))} /> {agentNames[agent]}</label>)}
        </div>
        <div className={ai.bulkButtons}>
          <button type="button" className={styles.primaryButton} disabled={!chosen.length || !targets.length} onClick={() => begin(true)}>批量开放试用</button>
          <button type="button" className={styles.secondaryButton} disabled={!chosen.length || !targets.length} onClick={() => begin(false)}>批量撤销试用</button>
        </div>
      </div>}
      {error && <p role="alert">{error} <button className={styles.secondaryButton} onClick={() => setVersion(v => v + 1)}>重试</button></p>}
      {!data && !error && <p role="status">正在读取用户…</p>}
      {data && !data.items.length && <p>没有符合条件的用户。</p>}
      {!!data?.items.length && <div className={styles.tableWrap}><table role="table" aria-label="试用账号" className={`${styles.table} ${ai.stackedTable} ${ai.trialTable}`}>
        <thead role="rowgroup"><tr role="row">{canWrite && <th role="columnheader" className={ai.selectAll}><label><input type="checkbox" aria-label="选择本页用户"
          checked={data.items.every(row => selected.includes(row.id))}
          onChange={event => setSelected(event.target.checked ? data.items.map(row => row.id) : [])} /> 选择本页</label></th>}
          <th role="columnheader">用户</th><th role="columnheader">账户状态</th><th role="columnheader">笔记发现</th><th role="columnheader">主动提问</th><th role="columnheader">查看状态</th></tr></thead>
        <tbody role="rowgroup">{data.items.map(row => <tr role="row" key={row.id}>
          {canWrite && <td role="cell" className={ai.trialSelect}><input type="checkbox" aria-label={`选择 ${row.username || row.maskedEmail}`} checked={selected.includes(row.id)}
            onChange={event => setSelected(current => event.target.checked ? [...current, row.id] : current.filter(id => id !== row.id))} /></td>}
          <td role="cell" className={ai.trialIdentity}><strong>{row.username || row.id}</strong><span className={ai.accountEmail}>{row.maskedEmail}</span></td>
          <td role="cell" className={ai.trialAccount}>{row.isActive ? '正常' : '已禁用'}</td>
          {agents.map(agent => <td role="cell" key={agent} className={ai.trialPermission}>
            <span className={ai.mobileLabel} aria-hidden="true">{agentNames[agent]}</span>
            <span className={`${styles.statusBadge} ${row[agent] ? styles.statusGood : styles.statusNeutral}`}>{row[agent] ? '已授权' : '未授权'}</span>
          </td>)}
          <td role="cell" className={ai.trialInspect}><div className={ai.trialStatusLinks}>
            {agents.map(agent => <Link key={agent} className={styles.secondaryButton} prefetch={false}
              aria-label={`查看${agentNames[agent]}状态`} href={agentPageHref(agent, row.id)}>{agentNames[agent]}</Link>)}
          </div></td>
        </tr>)}</tbody>
      </table></div>}
      {(page > 1 || data?.hasNext) && <div className={styles.pagination}>
        <button type="button" className={styles.secondaryButton} disabled={page === 1} onClick={() => navigate({ query, granted, page: page - 1 })}>上一页用户</button>
        <span>第 {page} 页</span>
        <button type="button" className={styles.secondaryButton} disabled={!data?.hasNext || page >= 500} onClick={() => navigate({ query, granted, page: page + 1 })}>下一页用户</button>
      </div>}
      {action !== null && <ReasonDialog title={action ? '确认批量开放试用' : '确认批量撤销试用'} onClose={() => setAction(null)} onSubmit={async reason => {
          const saved = await adminPost<BulkResult>(endpoint + '/access', { users: chosen.map(row => row.id), agents: targets, granted: action, enable, reason });
          setResult(saved);
          setSelected(saved.items.filter(row => row.outcome === 'failed' || row.outcome === 'unconfirmed').map(row => row.owner).filter((id, i, ids) => ids.indexOf(id) === i));
          setVersion(v => v + 1);
          setAction(null);
        }}>
        <p role="status">{action ? '开放' : '撤销'} {chosen.length} 人的试用权限。{targets.map(agent => {
          const updates = chosen.filter(row => (!action || row.isActive) && row[agent] !== action).length;
          const disabled = action ? chosen.filter(row => !row.isActive).length : 0;
          return ` ${agentNames[agent]}预计更新 ${updates} 人，${chosen.length - updates - disabled} 人无需修改${disabled ? `，${disabled} 人已禁用` : ''}。`;
        })}</p>
        {action && canEnable && <label><input type="checkbox" checked={enable} onChange={event => setEnable(event.target.checked)} /> 同时开启所选 Agent 生成</label>}
      </ReasonDialog>}
      {result && <div role="status" className={ai.inlineNotice}>
        <p>{result.items.filter(item => item.outcome === 'updated').length} 项已更新，{result.items.filter(item => item.outcome === 'unchanged').length} 项无需修改。</p>
        <ul>{result.items.filter(item => item.outcome === 'failed' || item.outcome === 'unconfirmed').map(item =>
          <li key={item.owner + item.agent}>{names[item.owner] || item.owner} · {agentNames[item.agent]} · {outcomes[item.outcome]}{item.message ? ` · ${item.message}` : ''}</li>)}
          {result.switches.map(item => <li key={item.agent}>{agentNames[item.agent]}生成开关 · {outcomes[item.outcome]}{item.message ? ` · ${item.message}` : ''}</li>)}</ul>
      </div>}
    </div>
  </section>;
}
