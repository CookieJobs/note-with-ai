import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../utils/auth';
import ProactiveQuestionSettings from './ProactiveQuestionSettings';

vi.mock('../../utils/auth', () => ({ authFetch: vi.fn() }));

const fetchMock = vi.mocked(authFetch);
const endpoint = '/api/chat/proactive-question';
const switchName = '在 AI 对话中显示为我准备的问题';

beforeEach(() => fetchMock.mockReset());
afterEach(cleanup);

it('retries a failed read, explains feedback and waits for confirmed changes', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  fetchMock.mockResolvedValueOnce(Response.json({ data: { automaticEnabled: true, feedback: [
    { id: 'action-1', action: 'incorrect', questionText: '你想找什么样的岗位？', createdAt: '2026-12-04T18:00:00Z' },
  ] } }));
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  fetchMock.mockResolvedValueOnce(Response.json({ data: {} }));
  fetchMock.mockResolvedValueOnce(Response.json({ data: {} }));
  const events = vi.fn();
  window.addEventListener('proactive-question-preference-change', events);
  try {
    render(<ProactiveQuestionSettings />);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法读取');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const settingSwitch = await screen.findByRole('switch', { name: switchName });
    expect(settingSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByText('已隐藏的主题'));
    expect(screen.getByText('你想找什么样的岗位？')).toBeVisible();
    expect(screen.getByText(/前提不对/)).toBeVisible();
    expect(screen.getByText('2026/12/5')).toHaveAttribute('datetime', '2026-12-04T18:00:00Z');
    fireEvent.click(settingSwitch);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法保存');
    expect(settingSwitch).toHaveAttribute('aria-checked', 'true');
    expect(events).not.toHaveBeenCalled();
    fireEvent.click(settingSwitch);
    await waitFor(() => expect(settingSwitch).toHaveAttribute('aria-checked', 'false'));
    expect(fetchMock).toHaveBeenNthCalledWith(4, `${endpoint}/preferences`, { method: 'PATCH', body: '{"automaticEnabled":false}' });
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(screen.queryByText('已隐藏的主题')).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenNthCalledWith(5, `${endpoint}/feedback/action-1`, { method: 'DELETE' });
    expect(events).toHaveBeenCalledTimes(2);
  } finally { window.removeEventListener('proactive-question-preference-change', events); }
});

it('leaves the settings absent for an account outside the rollout', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  render(<ProactiveQuestionSettings />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  expect(screen.queryByRole('switch', { name: switchName })).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
