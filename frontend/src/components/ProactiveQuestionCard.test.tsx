import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authFetch } from '../utils/auth';
import ProactiveQuestionCard from './ProactiveQuestionCard';

vi.mock('../utils/auth', () => ({ authFetch: vi.fn() }));

const fetchMock = vi.mocked(authFetch);
const question = { id: 'fixture', text: '你希望怎样带新人？', expiresAt: '2099-11-29T00:00:00Z' };
const endpoint = '/api/chat/proactive-question/fixture';

beforeEach(() => {
  fetchMock.mockReset();
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(cleanup);

it('loads evidence only on demand and keeps the answer entry available if reading fails', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  fetchMock.mockResolvedValueOnce(Response.json({ data: { whyNow: '因为你两次提到带人的不同方式。', sources: [
    { noteId: 'older', title: '原笔记', excerpt: '我喜欢帮新人做复盘。', noteDate: '2026-11-28T00:00:00Z' },
    { noteId: 'older', title: '原笔记', excerpt: '也喜欢一起理清方向。', noteDate: '2026-11-28T00:00:00Z' },
  ] } }));
  const onDismiss = vi.fn();
  const onAnswer = vi.fn();
  render(<ProactiveQuestionCard question={question} onAnswer={onAnswer} onDismiss={onDismiss} />);
  expect(fetchMock).not.toHaveBeenCalled();
  const evidence = screen.getByRole('button', { name: '为什么问我' });
  evidence.focus();
  fireEvent.click(evidence);
  const dialog = screen.getByRole('dialog', { name: '为什么问我' });
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法读取提问依据');
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('link', { name: '原笔记' })).toHaveAttribute('href', '/notes?highlight=older');
  expect(screen.getByText('我喜欢帮新人做复盘。')).toBeVisible();
  expect(screen.getByText('也喜欢一起理清方向。')).toBeVisible();
  expect(screen.getAllByRole('link', { name: '原笔记' })).toHaveLength(1);
  expect(dialog).toHaveAttribute('open');
  expect(fetchMock).toHaveBeenNthCalledWith(2, endpoint + '/evidence');
  fireEvent.click(screen.getByRole('button', { name: '关闭提问依据' }));
  expect(dialog).not.toHaveAttribute('open');
  expect(evidence).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '回答这个问题' }));
  expect(onAnswer).toHaveBeenCalledOnce();
});

it('reuses the request ID when retrying the same feedback action', async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const replacement = { requestId: 'feedback-request', action: 'incorrect', text: question.text, canRestore: true };
  fetchMock.mockResolvedValueOnce(Response.json({ data: { replacement } }));
  const onDismiss = vi.fn();
  render(<ProactiveQuestionCard question={question} onAnswer={vi.fn()} onDismiss={onDismiss} />);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  const feedback = screen.getByRole('button', { name: '前提不对' });
  fireEvent.click(feedback);
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.click(feedback);
  await waitFor(() => expect(onDismiss).toHaveBeenCalledWith('incorrect', { replacement }));
  const [first, second] = fetchMock.mock.calls;
  expect(first[0]).toBe(endpoint + '/feedback');
  expect(first[1]?.method).toBe('POST');
  expect(JSON.parse(String(first[1]?.body))).toMatchObject({ action: 'incorrect', requestId: expect.any(String) });
  expect(second).toEqual(first);
});


it('closes the feedback disclosure with Escape without submitting an action', () => {
  render(<ProactiveQuestionCard question={question} onAnswer={vi.fn()} onDismiss={vi.fn()} />);
  const trigger = screen.getByRole('button', { name: '更多操作' });
  fireEvent.click(trigger);
  const feedback = screen.getByRole('button', { name: '前提不对' });
  expect(feedback).toHaveFocus();
  expect(screen.queryByRole('button', { name: '换个问题' })).not.toBeInTheDocument();
  fireEvent.keyDown(feedback, { key: 'Escape' });
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('group', { name: '问题操作' })).not.toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('separates a long question from its setup without hiding either part', () => {
  const setup = '你在之前的复盘里提到，要分清一件事真正想达成的目标和达成目标的方法。后来你又写了一段关于产品定位和招募设计师的记录';
  const direct = '如果提高设计水准只是手段，你真正想让用户获得什么？';
  render(<ProactiveQuestionCard question={{ ...question, text: setup + '——' + direct }} onAnswer={vi.fn()} onDismiss={vi.fn()} />);
  expect(screen.getByRole('heading', { name: direct })).toBeVisible();
  expect(screen.getByText(setup)).toBeVisible();
});
