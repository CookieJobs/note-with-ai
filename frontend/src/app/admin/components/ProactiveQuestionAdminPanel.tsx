import { useEffect, useState } from 'react';
import Link from 'next/link';

import styles from '../admin.module.scss';
import { adminFetch, adminPost } from '../lib/adminApi';
import ReasonDialog from './ReasonDialog';

type Status = { enabled: boolean; billingReady: boolean; workerOnline: boolean; workerSeenAt: string | null };
type Access = { granted: boolean };
type Props = { canManage: boolean; account?: { id: string; isActive: boolean } };

export default function ProactiveQuestionAdminPanel({ canManage, account, inManagement, onChanged, refreshVersion }: Props & { inManagement?: boolean; onChanged?: () => void; refreshVersion?: number }) {
  const endpoint = account
    ? `/api/admin/users/${encodeURIComponent(account.id)}/proactive-question-access`
    : '/api/admin/ai/proactive-question-status';
  const [data, setData] = useState<Status | Access | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [target, setTarget] = useState<boolean | null>(null);
  const status = data && 'enabled' in data ? data : null;
  const active = status?.enabled ?? (data && 'granted' in data ? data.granted : false);
  const action = account
    ? (active ? '撤销主动提问试用' : '开放主动提问试用')
    : (active ? '关闭主动提问生成' : '开启主动提问生成');

  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError('');
    void adminFetch<Status | Access>(endpoint, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '读取主动提问配置失败');
    });
    return () => controller.abort();
  }, [endpoint, retry, refreshVersion]);

  return (
    <section className={styles.panel} aria-label="主动提问 Agent">
      <div className={styles.panelHeader}>
        <div>
          <h3 className={styles.panelTitle}>主动提问 Agent</h3>
          <p className={styles.panelDescription}>{account
            ? '获得试用权限后，后台可为该用户准备问题，问题会出现在 AI 对话首页。'
            : <>为获得试用权限的用户预先生成问题。{inManagement
              ? <Link href="/admin/ai/trials" className={styles.textLink}>管理试用名单</Link>
              : '试用权限在用户详情中设置。'}</>}</p>
        </div>
        {data && <span className={`${styles.statusBadge} ${active ? styles.statusGood : styles.statusNeutral}`}>
          {account ? (active ? '已开放试用' : '未开放试用') : (active ? '生成已开启' : '生成已关闭')}
        </span>}
      </div>
      {!data && !error && <p>正在读取主动提问配置…</p>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {status && (
        <>
          {!inManagement && <p className={styles.panelDescription}>Worker：{status.workerOnline ? '在线' : '未检测到心跳'}。
            {status.workerSeenAt && <>最近心跳 <time dateTime={status.workerSeenAt}>{new Date(status.workerSeenAt).toLocaleString('zh-CN')}</time>。</>}
            {!status.workerOnline && '生成需要部署环境中的 note-discovery-worker 运行。'}</p>}
          {!status.billingReady && <p className={styles.panelDescription}>请先配置并开启
            {inManagement ? <Link href="/admin/ai/agents" className={styles.textLink}>笔记发现的共享计费环境</Link> : '笔记发现的共享计费环境'}。</p>}
        </>
      )}
      <div className={styles.toolbar}>
        {(status || error) && <button type="button" className={styles.secondaryButton} onClick={() => setRetry(value => value + 1)}>刷新主动提问状态</button>}
        {data && canManage && <button type="button" className={styles.secondaryButton}
          disabled={!active && (account?.isActive === false || status?.billingReady === false)}
          onClick={() => setTarget(!active)}>{action}</button>}
      </div>
      {target !== null && <ReasonDialog title={action} onClose={() => setTarget(null)} onSubmit={async reason => {
        const updated = await adminPost<Status | Access>(endpoint, account ? { granted: target, reason } : { enabled: target, reason });
        setData(updated);
        setTarget(null);
        onChanged?.();
      }} />}
    </section>
  );
}
