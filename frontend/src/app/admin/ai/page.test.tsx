import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as api from '../lib/adminApi';
import type {
  AdminIdentity,
  AdminRole,
  AiUsage,
  FailedArtifact,
  ListResponse,
} from '../lib/contracts';
import AiPage from './page';
import NoteDiscoveryEnvironmentPanel from './NoteDiscoveryEnvironmentPanel';
import ProactiveQuestionAdminPanel from '../components/ProactiveQuestionAdminPanel';

const usage: AiUsage = {
  range: '30d',
  groups: [{
    provider: 'deepseek',
    operation: 'chat',
    calls: 3,
    succeeded: 2,
    inputTokens: 10,
    outputTokens: 20,
    knownTokenCalls: 1,
    costKnownCalls: 1,
    estimatedCostMicros: 2_000_000,
  }],
};

const failure: FailedArtifact = {
  noteId: 'note-1',
  userId: 'user-1',
  artifact: 'embedding',
  sourceRevision: 4,
  currentRevision: 4,
  attemptedAt: '2026-09-01T00:00:00.000Z',
  errorCode: 'EMBEDDING_FAILED',
};

const failures = (
  items: FailedArtifact[] = [failure],
  page = 1,
  hasNext = false,
): ListResponse<FailedArtifact> => ({
  items,
  pagination: { page, limit: 20, total: hasNext ? 21 : items.length, hasNext },
});

const session = (role: AdminRole): { admin: AdminIdentity } => ({
  admin: {
    id: `admin-${role}`,
    email: `${role}@example.com`,
    displayName: role,
    role,
  },
});

const proactiveStatus = '/api/admin/ai/proactive-question-status';
const proactiveEnvironment = { enabled: false, billingReady: true, workerOnline: true, workerSeenAt: null };
const discoveryStatus = '/api/admin/ai/note-discovery-status';
const environment = { enabled: true, configured: true, runnable: true };

function mockPage(role: AdminRole = 'owner') {
  return vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
    if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
    if (url === discoveryStatus) return Promise.resolve(environment);
    if (url === '/api/admin/auth/me') return Promise.resolve(session(role));
    if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
    if (url.startsWith('/api/admin/ai/failures')) return Promise.resolve(failures());
    return Promise.reject(new Error(`unexpected URL: ${url}`));
  });
}

describe('AiPage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows worker status and saves the generation switch with a reason', async () => {
    mockPage();
    const post = vi.spyOn(api, 'adminPost').mockResolvedValue({ ...proactiveEnvironment, enabled: true });
    render(<ProactiveQuestionAdminPanel canManage />);
    const panel = within(await screen.findByRole('region', { name: '主动提问 Agent' }));
    expect(await panel.findByText(/Worker：在线/)).toBeVisible();
    fireEvent.click(panel.getByRole('button', { name: '开启主动提问生成' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox', { name: '原因' }), { target: { value: '为本地试用开启生成' } });
    fireEvent.click(dialog.getByRole('button', { name: '确认' }));
    expect(await panel.findByRole('button', { name: '关闭主动提问生成' })).toBeVisible();
    expect(post).toHaveBeenCalledWith(proactiveStatus, { enabled: true, reason: '为本地试用开启生成' });
  });

  it('shows the configuration key blocking the owner from enabling discovery', async () => {
    const fetch = mockPage('owner');
    const original = fetch.getMockImplementation()!;
    fetch.mockImplementation((url, options) => url === discoveryStatus ? Promise.resolve({
      enabled: false, configured: false, runnable: false,
      configurationIssues: [{ key: 'NOTE_DISCOVERY_USER_DAILY_CNY', reason: 'missing' }],
    }) : original(url, options));
    render(<NoteDiscoveryEnvironmentPanel canManage />);

    expect(await screen.findByRole('button', { name: '开启环境总开关' })).toBeDisabled();
    const details = screen.getByText('查看配置缺项（1 项）');
    fireEvent.click(details);
    expect(screen.getByText('NOTE_DISCOVERY_USER_DAILY_CNY')).toBeVisible();
    expect(screen.getByText('未填写')).toBeVisible();
  });

  it('saves billing in the card and enables the switch without turning it on', async () => {
    const fetch = mockPage('owner');
    const original = fetch.getMockImplementation()!;
    const billingUrl = '/api/admin/ai/note-discovery-billing';
    const values = { inputPrice: '2', outputPrice: '8', embeddingPrice: '0', userDaily: '1', globalDaily: '5', reservation: '0.1' };
    fetch.mockImplementation((url, options) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve({ enabled: false, configured: false, runnable: false });
      if (url === billingUrl) return Promise.resolve(options?.method === 'POST'
        ? { enabled: false, configured: true, runnable: false }
        : { model: 'deepseek-flash', embeddingProvider: 'openrouter', embeddingModel: 'vector-model', enabled: false, values });
      return original(url, options);
    });
    render(<NoteDiscoveryEnvironmentPanel canManage />);

    fireEvent.click(await screen.findByRole('button', { name: '配置计费与预算' }));
    fireEvent.change(await screen.findByLabelText(/全局每日上限/), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: '保存计费与预算' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox', { name: '原因' }), { target: { value: '设置本地试用预算' } });
    fireEvent.click(dialog.getByRole('button', { name: '确认' }));
    expect(await screen.findByText('计费与预算已保存。')).toBeVisible();
    expect(screen.getByRole('button', { name: '开启环境总开关' })).toBeEnabled();
    expect(fetch).toHaveBeenCalledWith(billingUrl, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        ...values, globalDaily: '4', model: 'deepseek-flash', embeddingProvider: 'openrouter', embeddingModel: 'vector-model',
        reason: '设置本地试用预算',
      }),
    }));
  });

  it('lets the owner enter model prices without budget fields while limits are paused', async () => {
    const fetch = mockPage('owner');
    const original = fetch.getMockImplementation()!;
    const billingUrl = '/api/admin/ai/note-discovery-billing';
    fetch.mockImplementation((url, options) => url === billingUrl ? Promise.resolve({
      model: 'deepseek-flash', embeddingProvider: 'openrouter', embeddingModel: 'vector-model', enabled: false,
      usageLimitsEnabled: false,
      values: { inputPrice: '2', outputPrice: '8', embeddingPrice: '0', userDaily: '', globalDaily: '', reservation: '' },
    }) : original(url, options));
    render(<NoteDiscoveryEnvironmentPanel canManage />);
    fireEvent.click(await screen.findByRole('button', { name: '配置计费与预算' }));
    expect(await screen.findByLabelText(/生成模型输入单价/)).toBeVisible();
    expect(screen.queryByLabelText(/每用户每日上限|全局每日上限|单次预留上限/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存模型单价' }));
    expect(screen.getByRole('dialog', { name: '保存笔记发现模型单价' })).toBeVisible();
  });

  it('lets the owner enable discovery with an audited reason', async () => {
    const fetch = mockPage('owner');
    fetch.mockImplementation((url, options) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve({ enabled: options?.method === 'POST', runnable: options?.method === 'POST', configured: true });
      if (url === '/api/admin/auth/me') return Promise.resolve(session('owner'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      return Promise.resolve(failures());
    });
    render(<NoteDiscoveryEnvironmentPanel canManage />);

    fireEvent.click(await screen.findByRole('button', { name: '开启环境总开关' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox', { name: '原因' }), { target: { value: '为试用用户开启笔记发现' } });
    fireEvent.click(dialog.getByRole('button', { name: '确认' }));
    expect(await screen.findByRole('button', { name: '关闭环境总开关' })).toBeEnabled();
    expect(fetch).toHaveBeenCalledWith(discoveryStatus, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ enabled: true, reason: '为试用用户开启笔记发现' }),
    }));
  });

  it('shows independent loading states while all three requests are pending', () => {
    vi.spyOn(api, 'adminFetch').mockImplementation(() => new Promise(() => undefined));
    render(<AiPage />);

    expect(screen.getByText('正在确认重试权限…')).toBeInTheDocument();
    expect(screen.getByText('正在加载近 30 天数据…')).toBeInTheDocument();
    expect(screen.getByText('加载失败任务中…')).toBeInTheDocument();
  });

  it('loads identity, usage, and failures independently', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return new Promise(() => undefined);
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      return Promise.resolve(failures());
    });
    render(<AiPage />);

    expect(await screen.findByText('deepseek')).toBeInTheDocument();
    expect(screen.getByText(/note-1/)).toBeInTheDocument();
    expect(screen.getByText('正在确认重试权限…')).toBeInTheDocument();
    expect(screen.queryByText('加载 AI 用量中…')).not.toBeInTheDocument();
    expect(screen.queryByText('加载失败任务中…')).not.toBeInTheDocument();
  });

  it('keeps failure data usable when the usage request fails', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('owner'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.reject(new Error('用量不可用'));
      return Promise.resolve(failures());
    });
    render(<AiPage />);

    expect(await screen.findByRole('alert', { name: 'AI 用量错误' })).toHaveTextContent('用量不可用');
    expect(screen.getByText(/note-1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新加载 AI 用量' })).toBeInTheDocument();
  });

  it('keeps usage and failure data visible when identity loading fails', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.reject(new Error('身份不可用'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      return Promise.resolve(failures());
    });
    render(<AiPage />);

    expect(await screen.findByRole('alert', { name: '管理员身份错误' })).toHaveTextContent('身份不可用');
    expect(screen.getByText('deepseek')).toBeInTheDocument();
    expect(screen.getByText(/note-1/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '安全重试' })).not.toBeInTheDocument();
  });

  it('keeps usage data usable when the failure request fails', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('owner'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      return Promise.reject(new Error('失败任务不可用'));
    });
    render(<AiPage />);

    expect(await screen.findByRole('alert', { name: '失败任务错误' })).toHaveTextContent('失败任务不可用');
    expect(screen.getByText('deepseek')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新加载失败任务' })).toBeInTheDocument();
  });

  it('renders explicit empty states for both usage and failures', async () => {
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('viewer'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve({ ...usage, groups: [] });
      return Promise.resolve(failures([]));
    });
    render(<AiPage />);

    expect(await screen.findByText('暂无 AI 用量')).toBeInTheDocument();
    expect(screen.getByText('暂无失败任务')).toBeInTheDocument();
  });

  it('loads and retries the migrated note discovery configuration panel', async () => {
    let environmentCalls = 0;
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === '/api/admin/auth/me') return Promise.resolve(session('viewer'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) {
        environmentCalls += 1;
        if (environmentCalls === 1) return Promise.reject(new Error('环境配置暂不可读'));
        return Promise.resolve(environment);
      }
      return Promise.resolve(failures());
    });
    render(<NoteDiscoveryEnvironmentPanel canManage={false} />);
    const panel = within(screen.getByRole('region', { name: '笔记发现 Agent' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('环境配置暂不可读');
    fireEvent.click(panel.getByRole('button', { name: '重新读取环境配置' }));
    expect(await panel.findByText('运行配置已就绪')).toBeInTheDocument();
    expect(panel.getByText('发现任务还需要后台 Worker 运行。')).toBeInTheDocument();
  });

  it('switches 7d/30d usage without refetching failure pagination', async () => {
    const fetch = mockPage();
    render(<AiPage />);
    await screen.findByText('deepseek');
    expect(screen.getByRole('button', { name: '30 天' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '7 天' }));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/admin/ai/usage?range=7d'));
    expect(screen.getByRole('button', { name: '7 天' })).toHaveAttribute('aria-pressed', 'true');
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/ai/failures'))).toHaveLength(1);
  });

  it('keeps the newest usage response when range requests resolve out of order', async () => {
    const pending: Array<{
      range: '7d' | '30d';
      resolve: (value: AiUsage) => void;
      reject: (error: Error) => void;
    }> = [];
    const latest30d: AiUsage = {
      ...usage,
      groups: [{ ...usage.groups[0], provider: 'latest-30d' }],
    };
    const sevenDay: AiUsage = {
      ...usage,
      range: '7d',
      groups: [{ ...usage.groups[0], provider: 'seven-day' }],
    };
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('viewer'));
      if (url.startsWith('/api/admin/ai/failures')) return Promise.resolve(failures([]));
      const range = url.endsWith('range=7d') ? '7d' : '30d';
      return new Promise<AiUsage>((resolve, reject) => pending.push({ range, resolve, reject }));
    });
    render(<AiPage />);
    await waitFor(() => expect(pending).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '7 天' }));
    await waitFor(() => expect(pending).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: '30 天' }));
    await waitFor(() => expect(pending).toHaveLength(3));

    pending[2].resolve(latest30d);
    expect(await screen.findByText('latest-30d')).toBeInTheDocument();
    pending[1].resolve(sevenDay);
    pending[0].resolve(usage);

    await waitFor(() => expect(screen.queryByText('seven-day')).not.toBeInTheDocument());
    expect(screen.getByText('latest-30d')).toBeInTheDocument();
  });

  it('ignores an older usage failure after a newer range succeeds', async () => {
    const pending: Array<{
      resolve: (value: AiUsage) => void;
      reject: (error: Error) => void;
    }> = [];
    const sevenDay: AiUsage = {
      ...usage,
      range: '7d',
      groups: [{ ...usage.groups[0], provider: 'seven-day' }],
    };
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('viewer'));
      if (url.startsWith('/api/admin/ai/failures')) return Promise.resolve(failures([]));
      return new Promise<AiUsage>((resolve, reject) => pending.push({ resolve, reject }));
    });
    render(<AiPage />);
    await waitFor(() => expect(pending).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '7 天' }));
    await waitFor(() => expect(pending).toHaveLength(2));
    pending[1].resolve(sevenDay);
    expect(await screen.findByText('seven-day')).toBeInTheDocument();
    pending[0].reject(new Error('旧请求失败'));

    await waitFor(() => expect(screen.queryByRole('alert', { name: 'AI 用量错误' })).not.toBeInTheDocument());
    expect(screen.getByText('seven-day')).toBeInTheDocument();
  });

  it('paginates failures independently with nested pagination', async () => {
    const fetch = vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('owner'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(usage);
      if (url.endsWith('page=1&limit=20')) return Promise.resolve(failures([failure], 1, true));
      if (url.endsWith('page=2&limit=20')) return Promise.resolve(failures([], 2, false));
      return Promise.reject(new Error(`unexpected URL: ${url}`));
    });
    render(<AiPage />);
    await screen.findByText(/note-1/);

    fireEvent.click(screen.getByRole('button', { name: '下一页失败任务' }));

    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/admin/ai/failures?page=2&limit=20'));
    expect(screen.getByText('第 2 页')).toBeInTheDocument();
    expect(screen.getByText('暂无失败任务')).toBeInTheDocument();
  });

  it('renders partial token totals with coverage and reserves accumulation copy for zero coverage', async () => {
    const mixedUsage: AiUsage = {
      range: '30d',
      groups: [
        usage.groups[0],
        {
          provider: 'dashscope',
          operation: 'embedding',
          calls: 1,
          succeeded: 1,
          inputTokens: null,
          outputTokens: null,
          knownTokenCalls: 0,
          costKnownCalls: 0,
          estimatedCostMicros: null,
        },
      ],
    };
    vi.spyOn(api, 'adminFetch').mockImplementation((url) => {
      if (url === proactiveStatus) return Promise.resolve(proactiveEnvironment);
      if (url === discoveryStatus) return Promise.resolve(environment);
      if (url === '/api/admin/auth/me') return Promise.resolve(session('viewer'));
      if (url.startsWith('/api/admin/ai/usage')) return Promise.resolve(mixedUsage);
      return Promise.resolve(failures([]));
    });
    render(<AiPage />);

    const knownRow = await screen.findByRole('row', { name: /deepseek/ });
    const knownCells = within(knownRow).getAllByRole('cell');
    expect(knownCells[3]).toHaveTextContent('67%');
    expect(within(knownCells[4]).getByText('30')).toBeInTheDocument();
    expect(within(knownCells[4]).getByText('覆盖 50%')).toBeInTheDocument();
    expect(within(knownCells[5]).getByText('¥2.00')).toBeInTheDocument();
    expect(within(knownCells[5]).getByText('覆盖 50%')).toBeInTheDocument();

    const unknownRow = screen.getByRole('row', { name: /dashscope/ });
    const unknownCells = within(unknownRow).getAllByRole('cell');
    for (const cell of unknownCells.slice(4)) {
      expect(within(cell).getByText('数据积累中')).toBeInTheDocument();
      expect(within(cell).getByText('覆盖 0%')).toBeInTheDocument();
    }
  });

  it.each([
    ['owner', true],
    ['operator', true],
    ['support', false],
    ['viewer', false],
  ] as const)('shows retry controls for %s according to role', async (role, allowed) => {
    mockPage(role);
    render(<AiPage />);
    await screen.findByText(/note-1/);

    if (allowed) expect(screen.getByRole('button', { name: '安全重试' })).toBeInTheDocument();
    else expect(screen.queryByRole('button', { name: '安全重试' })).not.toBeInTheDocument();
  });

  it('posts canonical retry input, shows pending, refetches failures, and exposes the result', async () => {
    const fetch = mockPage('operator');
    let resolveRetry!: (value: unknown) => void;
    const post = vi.spyOn(api, 'adminPost').mockImplementation(
      () => new Promise((resolve) => { resolveRetry = resolve; }),
    );
    render(<AiPage />);
    fireEvent.click(await screen.findByRole('button', { name: '安全重试' }));
    fireEvent.change(screen.getByLabelText('原因'), { target: { value: '重新生成缺失向量' } });
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    expect(post).toHaveBeenCalledWith('/api/admin/ai/failures/note-1/retry', {
      artifact: 'embedding',
      expectedRevision: 4,
      reason: '重新生成缺失向量',
    });
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled();
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/ai/failures'))).toHaveLength(1);

    resolveRetry({ retryStatus: 'saved' });
    expect(await screen.findByRole('status')).toHaveTextContent('重试结果：处理完成，已保存');
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/ai/failures'))).toHaveLength(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('retains retry errors in the dialog without refetching failures', async () => {
    const fetch = mockPage('owner');
    vi.spyOn(api, 'adminPost').mockRejectedValue(new Error('revision 已变化'));
    render(<AiPage />);
    fireEvent.click(await screen.findByRole('button', { name: '安全重试' }));
    fireEvent.change(screen.getByLabelText('原因'), { target: { value: '重新生成缺失向量' } });
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('revision 已变化');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/ai/failures'))).toHaveLength(1);
  });
});
