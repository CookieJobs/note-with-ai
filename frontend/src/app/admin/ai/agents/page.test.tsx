import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import * as api from '../../lib/adminApi';
import AgentOverview from './AgentOverview';
import AgentPage from './AgentPage';
import AgentTrialsPage from '../trials/page';
import { endpoint } from './data';

const navigation = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => navigation }));

const alpha = '111111111111111111111111';
const beta = '222222222222222222222222';
const resultId = '333333333333333333333333';
const environment = { enabled: true, configured: true, runnable: true, grantedCount: 2, loop: null };
function mockReads(role: string) {
  vi.spyOn(api, 'adminFetch').mockImplementation(async url => {
    if (url === '/api/admin/auth/me') return { admin: { role } };
    if (url === endpoint + '/status') return { worker: { online: true, seenAt: null }, note_discovery: environment, proactive_question: environment };
    if (url.endsWith('/note-discovery-status')) return environment;
    if (url.endsWith('/proactive-question-status')) return { ...environment, billingReady: true, workerOnline: true };
    if (url.startsWith(endpoint + '/accounts')) return { items: [
      { id: alpha, username: 'alpha', maskedEmail: 'a***@example.invalid', isActive: true, note_discovery: false, proactive_question: false },
      { id: beta, username: 'beta', maskedEmail: 'b***@example.invalid', isActive: false, note_discovery: false, proactive_question: false },
    ], hasNext: false };
    if (url.startsWith(endpoint + '/results')) return { items: [{ id: resultId, owner: alpha, status: 'ready', at: null }], hasNext: false };
    if (url.startsWith(endpoint + '/metrics')) return { prepared: 1 };
    if (url.startsWith(endpoint + '/queue')) return { items: [], hasNext: false, counts: {} };
    if (url.startsWith(endpoint + '/runs')) return { items: [], hasNext: false };
    if (url.startsWith(endpoint + '/diagnostics')) return { eligible: true, hasCandidate: true };
    throw new Error(url);
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  navigation.replace.mockClear();
});

it('copies the persisted task ID from both the queue and recent history', async () => {
  mockReads('operator');
  const runId = '444444444444444444444444';
  const scheduledId = '555555555555555555555555';
  const writeText = vi.fn().mockResolvedValue(undefined);
  const success = vi.spyOn(toast, 'success').mockImplementation(() => 1);
  const failure = vi.spyOn(toast, 'error').mockImplementation(() => 2);
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  const reads = vi.mocked(api.adminFetch);
  const original = reads.getMockImplementation()!;
  reads.mockImplementation(async (url, options) => {
    if (url.startsWith(endpoint + '/queue')) return { items: [
      { id: scheduledId, owner: alpha, phase: 'scan', status: 'scheduled' },
    ], counts: { scheduled: 1 }, hasNext: false };
    if (url.startsWith(endpoint + '/runs')) return { items: [
      { id: runId, owner: alpha, status: 'failed', createdAt: '2026-12-03T02:13:14Z', failure: 'usage_unknown',
        providerCalls: [{ attempt: 1, requestId: 'fixture-request', model: 'deepseek-flash', startedAt: '2026-12-03T02:13:14Z',
          durationMs: 7, delivery: 'delivery_unknown', phase: 'dns', code: 'ENOTFOUND' }] },
    ], hasNext: false };
    return original(url, options);
  });
  render(<AgentOverview agent="proactive_question" owner={null} />);
  const queue = within(await screen.findByRole('table', { name: '队列明细' }));
  const history = within(await screen.findByRole('table', { name: '最近任务' }));
  expect(queue.getByText(scheduledId)).toBeVisible();
  expect(history.getByText(runId)).toBeVisible();
  expect(history.getByRole('button', { name: `复制任务 ID ${runId}` })).toHaveTextContent(runId);
  expect(history.queryByText('复制', { exact: true })).toBeNull();
  fireEvent.click(queue.getByRole('button', { name: `复制任务 ID ${scheduledId}` }));
  fireEvent.click(history.getByRole('button', { name: `复制任务 ID ${runId}` }));
  await waitFor(() => expect(success).toHaveBeenCalledTimes(2));
  expect(success).toHaveBeenLastCalledWith('任务 ID 已复制');
  expect(writeText.mock.calls).toEqual([[scheduledId], [runId]]);
  writeText.mockRejectedValueOnce(new Error('clipboard permission denied'));
  fireEvent.click(history.getByRole('button', { name: `复制任务 ID ${runId}` }));
  await waitFor(() => expect(failure).toHaveBeenCalledWith('复制失败，请手动复制任务 ID'));
  expect(history.getByText(runId)).toBeVisible();
  fireEvent.click(history.getByText('请求诊断（1）'));
  expect(history.getByText('ENOTFOUND')).toBeVisible();
  expect(history.getByText(/未确认是否送达.*DNS 解析/)).toBeVisible();
  expect(history.getByText('fixture-request')).toBeVisible();
});

it('opens both agents for selected accounts and reports individual outcomes on the same page', async () => {
  mockReads('owner');
  const write = vi.spyOn(api, 'adminPost').mockResolvedValue({
    items: [{ owner: alpha, agent: 'note_discovery', outcome: 'updated' }, { owner: beta, agent: 'note_discovery', outcome: 'failed', message: '账号已禁用' }],
    switches: [{ agent: 'note_discovery', outcome: 'updated' }],
  });
  render(await AgentTrialsPage({ searchParams: Promise.resolve({}) }));
  const trials = within(screen.getByRole('region', { name: '试用名单' }));
  fireEvent.click(await trials.findByRole('checkbox', { name: '选择本页用户' }));
  fireEvent.click(trials.getByRole('checkbox', { name: '笔记发现' }));
  fireEvent.click(trials.getByRole('checkbox', { name: '主动提问' }));
  fireEvent.click(trials.getByRole('button', { name: '批量开放试用' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('status')).toHaveTextContent('开放 2 人');
  fireEvent.click(dialog.getByRole('checkbox', { name: '同时开启所选 Agent 生成' }));
  fireEvent.change(dialog.getByLabelText('原因'), { target: { value: '试用团队验证两个 Agent' } });
  fireEvent.click(dialog.getByRole('button', { name: '确认' }));
  expect(await trials.findByText(/beta.*账号已禁用/)).toBeInTheDocument();
  expect(write).toHaveBeenCalledWith(endpoint + '/access', {
    users: [alpha, beta], agents: ['note_discovery', 'proactive_question'], granted: true, enable: true, reason: '试用团队验证两个 Agent',
  });
  expect(api.adminFetch).not.toHaveBeenCalledWith(endpoint + '/status', expect.anything());
});

it('loads generated content only after a single authorized review and clears it on agent switch', async () => {
  mockReads('owner');
  const write = vi.spyOn(api, 'adminPost').mockResolvedValue({ title: '实际生成标题', paragraphs: ['实际生成内容'] });
  const view = render(<AgentOverview agent="note_discovery" owner={null} />);
  const results = within(screen.getByRole('region', { name: '笔记发现生成结果' }));
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(await results.findByRole('button', { name: '抽查内容' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('原因'), { target: { value: '核对本轮生成质量' } });
  fireEvent.click(dialog.getByRole('button', { name: '确认' }));
  expect(await results.findByText('实际生成内容')).toBeVisible();
  expect(write).toHaveBeenCalledWith(endpoint + '/review', { kind: 'discovery', owner: alpha, id: resultId, reason: '核对本轮生成质量' });
  view.rerender(<AgentOverview agent="proactive_question" owner={null} />);
  expect(screen.queryByText('实际生成内容')).toBeNull();
});


it('offers the shared Worker explanation with separate Agent flows', async () => {
  mockReads('viewer');
  render(<AgentOverview agent="note_discovery" owner={null} />);
  const worker = within(screen.getByRole('region', { name: '共享后台服务' }));
  const explanation = worker.getByText('Worker 和 Agent 怎么运行？');
  const disclosure = explanation.closest('details');
  expect(disclosure).not.toHaveAttribute('open');
  fireEvent.click(explanation);
  expect(disclosure).toHaveAttribute('open');
  expect(worker.getByRole('heading', { name: '笔记发现' })).toBeVisible();
  expect(worker.getByRole('heading', { name: '主动提问' })).toBeVisible();
});

it('loads only the selected Agent settings and operations', async () => {
  mockReads('owner');
  render(<AgentOverview agent="proactive_question" owner={null} />);
  expect(screen.getByRole('region', { name: '主动提问 Agent' })).toBeVisible();
  expect(screen.queryByRole('region', { name: '笔记发现 Agent' })).not.toBeInTheDocument();
  expect(await screen.findByRole('region', { name: '主动提问运行详情' })).toBeVisible();
  expect(api.adminFetch).not.toHaveBeenCalledWith('/api/admin/ai/note-discovery-status', expect.anything());
});

it('opens account diagnostics from a shareable link on the separate list route', async () => {
  mockReads('owner');
  const list = render(await AgentTrialsPage({ searchParams: Promise.resolve({ q: 'alpha', granted: 'note_discovery', page: '2' }) }));
  expect(screen.getByRole('textbox', { name: '搜索用户' })).toHaveValue('alpha');
  expect(screen.getByRole('combobox', { name: '授权筛选' })).toHaveValue('note_discovery');
  expect(screen.getByText('第 2 页')).toBeVisible();
  expect((await screen.findAllByRole('link', { name: '查看笔记发现状态' }))[0]).toHaveAttribute('href',
    `/admin/ai/agents?owner=${alpha}#agent-operations`);
  expect(screen.getAllByRole('link', { name: '查看主动提问状态' })[0]).toHaveAttribute('href',
    `/admin/ai/agents/proactive-question?owner=${alpha}#agent-operations`);
  expect(api.adminFetch).toHaveBeenCalledWith(endpoint + '/accounts?q=alpha&page=2&granted=note_discovery', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '上一页用户' }));
  expect(navigation.replace).toHaveBeenCalledWith('/admin/ai/trials?q=alpha&granted=note_discovery', { scroll: false });

  list.unmount();
  vi.mocked(api.adminFetch).mockClear();
  render(await AgentPage({ agent: 'proactive_question', searchParams: Promise.resolve({ owner: alpha }) }));
  expect(screen.queryByRole('region', { name: '试用名单' })).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '运行与结果' })).toHaveFocus();
  const operations = within(screen.getByRole('region', { name: '运行与结果' }));
  const details = within(operations.getByRole('region', { name: '主动提问运行详情' }));
  expect(details.getByText(alpha)).toBeVisible();
  expect(await details.findByText('存在待展示候选结果。')).toBeVisible();
  expect(vi.mocked(api.adminFetch).mock.calls.some(([url]) => String(url).startsWith(endpoint + '/accounts'))).toBe(false);
  fireEvent.click(details.getByRole('button', { name: '取消账号筛选' }));
  expect(navigation.replace).toHaveBeenLastCalledWith('/admin/ai/agents/proactive-question#agent-operations', { scroll: false });
});

it('filters the current queue and recent tasks independently with visible status buttons', async () => {
  mockReads('owner');
  render(<AgentOverview agent="note_discovery" owner={null} />);

  const queue = within(screen.getByRole('group', { name: '队列状态' }));
  const tasks = within(screen.getByRole('group', { name: '任务状态' }));
  expect(queue.getByRole('button', { name: /^全部/ })).toHaveAttribute('aria-pressed', 'true');
  expect(tasks.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(queue.getByRole('button', { name: /^等待领取/ }));
  expect(queue.getByRole('button', { name: /^等待领取/ })).toHaveAttribute('aria-pressed', 'true');
  expect(tasks.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
  expect(api.adminFetch).toHaveBeenCalledWith(
    endpoint + '/queue?agent=note_discovery&page=1&state=waiting', expect.anything(),
  );

  fireEvent.click(tasks.getByRole('button', { name: '失败' }));
  expect(tasks.getByRole('button', { name: '失败' })).toHaveAttribute('aria-pressed', 'true');
  expect(queue.getByRole('button', { name: /^等待领取/ })).toHaveAttribute('aria-pressed', 'true');
  expect(api.adminFetch).toHaveBeenCalledWith(
    endpoint + '/runs?agent=note_discovery&page=1&status=failed', expect.anything(),
  );
  expect(await screen.findByText('没有符合条件的任务。')).toBeVisible();
});
