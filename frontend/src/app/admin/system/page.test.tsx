import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as api from '../lib/adminApi';
import type { SystemHealth } from '../lib/contracts';
import SystemPage from './page';

const healthy: SystemHealth = {
  mongo: { readyState: 'connected' },
  uptimeSeconds: 42,
  applicationVersion: '1.2.3',
  failedArtifacts: 0,
  aiSuccessRate24h: 0.98,
};

const inspirationQueue = { items: [], counts: {}, hasNext: false };

function mockSystem(health: () => Promise<SystemHealth>) {
  return vi.spyOn(api, 'adminFetch').mockImplementation(async url =>
    url.startsWith('/api/admin/ai/agents/queue') ? inspirationQueue : health());
}

describe('SystemPage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports database and AI separately using only safe response fields', async () => {
    let resolveHealth!: (value: SystemHealth) => void;
    mockSystem(() => new Promise(resolve => { resolveHealth = resolve; }));
    render(<SystemPage />);
    expect(screen.getByText('加载系统状态中…')).toBeInTheDocument();

    resolveHealth({ ...healthy, secret: 'must-never-render' } as SystemHealth);
    expect(await screen.findByText('数据库已连接')).toHaveAttribute('role', 'status');
    expect(screen.getByText('最近 24 小时存在未成功调用')).toBeInTheDocument();
    expect(screen.getByText('98%')).toBeInTheDocument();
    expect(screen.queryByText('健康')).not.toBeInTheDocument();
    expect(screen.getByText('42 秒')).toBeInTheDocument();
    expect(screen.queryByText('must-never-render')).not.toBeInTheDocument();
  });

  it('shows persisted inspiration tasks independently of system health', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation(async url => url.startsWith('/api/admin/ai/agents/queue')
      ? { counts: { expired: 1 }, items: [{ id: 'job', owner: 'user-fixture', status: 'expired', phase: 'claimed' }], hasNext: false }
      : healthy);
    render(<SystemPage />);
    const queue = within(screen.getByRole('region', { name: '定期灵感队列' }));
    expect(await queue.findByRole('table', { name: '队列明细' })).toHaveTextContent('user-fixture');
    expect(queue.getByRole('table')).toHaveTextContent('租约到期');
  });

  it('keeps a pending database connection distinct from missing AI data', async () => {
    mockSystem(async () => ({ ...healthy, mongo: { readyState: 'connecting' }, aiSuccessRate24h: null }));
    render(<SystemPage />);

    expect(await screen.findByText('数据库连接中')).toHaveAttribute('role', 'status');
    expect(screen.getByText('暂无调用数据')).toBeInTheDocument();
  });

  it('shows an error and recovers through an explicit retry', async () => {
    let first = true;
    mockSystem(async () => {
      if (first) { first = false; throw new Error('健康接口不可用'); }
      return healthy;
    });
    render(<SystemPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('健康接口不可用');
    fireEvent.click(screen.getByRole('button', { name: '重新加载系统状态' }));
    expect(await screen.findByText('数据库已连接')).toHaveAttribute('role', 'status');
  });
});
