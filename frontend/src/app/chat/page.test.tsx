import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import ChatPage from './page';
import { WorkspaceContext, type WorkspaceContextValue } from '../../components/workspace/WorkspaceContext';
import type { IChat } from '../../types';
import { noteDiscoveries } from '../../services/noteDiscoveries';
import { readChatSourceReturn, rememberChatSourceReturn } from '../../utils/chatSourceReturn';

const { authFetch, router, searchParams, readCurrentProactiveQuestion } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  readCurrentProactiveQuestion: vi.fn(),
  searchParams: { value: '' },
  router: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock('../../services/proactiveQuestions', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/proactiveQuestions')>(),
  readCurrentProactiveQuestion, recordProactiveQuestionVisit: async () => ({ ok: true }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/chat',
  useSearchParams: () => new URLSearchParams(searchParams.value),
}));
vi.mock('../../utils/auth', () => ({
  authFetch,
  isAuthenticated: () => true,
  getUser: () => ({ id: 'user-1', username: '测试用户' }),
  logout: vi.fn(),
}));
vi.mock('../../services/noteDiscoveries', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/noteDiscoveries')>();
  return { ...actual, noteDiscoveries: { ...actual.noteDiscoveries, availability: vi.fn(async () => ({ available: false })) } };
});
vi.mock('../../services/inspirationService', () => ({
  getUnviewedInspirationCount: async () => 0,
}));

const history: IChat = {
  id: 'history-1',
  title: '上次的对话',
  messages: [{ role: 'user', content: '这是历史消息' }],
};

function sessionsResponse(sessions: IChat[]) {
  return { ok: true, json: async () => ({ success: true, data: { sessions } }) };
}

function committedResponse(session: IChat) {
  const stream = `data: ${JSON.stringify({ type: 'committed', session })}\n\ndata: [DONE]\n\n`;
  let delivered = false;
  return {
    ok: true,
    body: { getReader: () => ({
      read: async () => {
        if (delivered) return { done: true };
        delivered = true;
        return { done: false, value: new TextEncoder().encode(stream) };
      },
      cancel: async () => {},
      releaseLock: () => {},
    }) },
  };
}

async function loadServerHistory() {
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
}

function expectNewConversation() {
  expect(screen.getByText('今天，想从哪里聊起？')).toBeInTheDocument();
  expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '上次的对话' })).not.toHaveAttribute('aria-current');
}

describe('chat page entry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    searchParams.value = '';
    window.history.replaceState(null, '', '/chat');
    vi.mocked(noteDiscoveries.availability).mockResolvedValue({available:false});
    router.replace.mockImplementation((href: string) => { searchParams.value = new URL(href, 'http://localhost').search.slice(1); });
    localStorage.clear();
    sessionStorage.clear();
    authFetch.mockResolvedValue(sessionsResponse([history]));
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({ data: { experience: 'legacy', question: null } }) });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true, value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  });

  it.each(['no question', 'reading failed'])('keeps the ordinary composer when proactive questions have %s', async (mode) => {
    readCurrentProactiveQuestion.mockResolvedValue(mode === 'no question'
      ? { ok: true, json: async () => ({ data: { experience: 'proactive', question: null } }) }
      : { ok: false, status: 503 });
    render(<StrictMode><ChatPage /></StrictMode>);
    await loadServerHistory();
    expect(readCurrentProactiveQuestion).toHaveBeenCalledOnce();
    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(screen.queryByRole('region', { name: '回声' })).not.toBeInTheDocument();
    expect(noteDiscoveries.availability).not.toHaveBeenCalled();
    expect(authFetch.mock.calls.some(([url]) => url === '/api/chat/robot/intro')).toBe(false);
  });

  it('does not insert a late question on top of an ordinary chat draft', async () => {
    let finishRead!: (value: unknown) => void;
    readCurrentProactiveQuestion.mockReturnValue(new Promise(resolve => { finishRead = resolve; }));
    render(<ChatPage />);
    await loadServerHistory();
    const composer = screen.getByRole('textbox');
    fireEvent.change(composer, { target: { value: '我先想聊另一件事。' } });
    await act(async () => finishRead({ ok: true, json: async () => ({ data: { experience: 'proactive',
      question: { id: 'late', text: '你还想做管理吗？', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    } }) }));
    expect(composer).toHaveValue('我先想聊另一件事。');
    expect(screen.queryByRole('region', { name: '回声' })).not.toBeInTheDocument();
  });

  it('shows a prepared question on entry and only binds an explicitly selected answer', async () => {
    const question = { id: 'prepared-question', text: '你还想做管理吗？', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sourceNotes: [
        { noteId: 'first-note', title: '之前的职业选择', noteDate: '2026-11-28T00:00:00.000Z' },
        { noteId: 'second-note', title: '这周带新人', noteDate: '2026-11-29T00:00:00.000Z' },
      ] };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({ data: { experience: 'proactive', question } }) });
    const sent: { questionId?: string; messages: { role: string; content: string }[] }[] = [];
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url !== '/api/chat') return sessionsResponse([]);
      const body = JSON.parse(String(options?.body));
      sent.push(body);
      const history = body.questionId ? [{ role: 'assistant', content: question.text }, ...body.messages] : body.messages;
      return committedResponse({ id: 'committed-' + sent.length, title: '已保存', messages: history });
    });
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByText(question.text)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '之前的职业选择' })).toHaveAttribute('href', '/notes?highlight=first-note');
    expect(screen.getByRole('link', { name: '这周带新人' })).toHaveAttribute('href', '/notes?highlight=second-note');
    expect(screen.getByRole('button', { name: '为什么问我' })).toHaveAttribute('aria-haspopup', 'dialog');
    expect(noteDiscoveries.availability).not.toHaveBeenCalled();
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    fireEvent.change(composer, { target: { value: '我想聊别的' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await loadServerHistory();
    expect(sent[0]?.questionId).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: '开启新对话' }));
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '回答这个问题' }));
    expect(screen.queryByRole('region', { name: '回声' })).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent(question.text);
    expect(screen.queryByText('今天，想从哪里聊起？')).not.toBeInTheDocument();
    expect(sent).toHaveLength(1);
    fireEvent.change(composer, { target: { value: '想，我也想参与决定方向。' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await loadServerHistory();
    expect(sent[1]?.questionId).toBe(question.id);
    expect(sent[1]?.messages.map(message => message.role)).toEqual(['user']);
  });

  it.each(['断流', '超时', '刷新后恢复', '服务端未提交', '另一端已回答'])(
    'renders first-answer chunks and recovers the original request after %s', async (failure) => {
      const question = { id: 'prepared-question', text: '你现在怎么看管理这件事？', expiresAt: new Date(Date.now() + 300_000).toISOString() };
      const answer = '我想先试试带新人。';
      const saved: IChat = { id: 'saved-answer', title: '已保存的首答', sourceMode: 'proactive_question', messages: [
        { role: 'assistant', content: question.text }, { role: 'user', content: answer }, { role: 'assistant', content: '完整回答。', sourceSnapshots: [
          { noteId: 'source-note', title: '我之前的想法', contentText: '笔记里的一小段', revision: 1, updatedAt: '2026-11-28T00:00:00Z', hasImages: false },
        ] },
      ] };
      const posts: { questionId: string; requestId: string }[] = [];
      let closeStream!: () => void;
      let historyReads = 0;
      let statusQuery = '';
      readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({ data: { experience: 'proactive', question } }) });
      authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
        if (url.startsWith('/api/chat/sessions')) return sessionsResponse(++historyReads > 1 ? [saved] : []);
        if (url.includes('answer-status')) {
          statusQuery = url;
          const data = failure === '另一端已回答' ? { status: 'conflict', sessionId: saved.id }
            : failure === '服务端未提交' ? { status: 'uncommitted' } : { status: 'committed', session: saved };
          return { ok: true, json: async () => ({ data }) };
        }
        if (url !== '/api/chat') return { ok: false };
        posts.push(JSON.parse(String(options?.body)));
        if (posts.length > 1) return committedResponse(saved);
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"chunk":"正在生成的回复"}\n\n'));
            closeStream = () => controller.close();
          },
        }));
      });
      const page = render(<ChatPage />);
      await loadServerHistory();
      fireEvent.click(screen.getByRole('button', { name: '回答这个问题' }));
      const composer = screen.getByRole('textbox', { name: '聊天消息' });
      fireEvent.change(composer, { target: { value: answer } });
      fireEvent.keyDown(composer, { key: 'Enter' });
      await loadServerHistory();
      expect(screen.getByText('正在生成的回复')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '已保存的首答' })).not.toBeInTheDocument();
      expect(localStorage.getItem('chat_sessions_user-1')).not.toContain('正在生成的回复');
      if (failure === '超时') await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      else await act(async () => { closeStream(); });
      expect(screen.queryByText('正在生成的回复')).not.toBeInTheDocument();
      expect(composer).toHaveValue(answer);
      if (failure === '刷新后恢复') {
        page.unmount();
        render(<ChatPage />);
        await loadServerHistory();
      }
      fireEvent.click(screen.getByRole('button', { name: '确认并重试首答' }));
      await loadServerHistory();
      expect(statusQuery).toContain(`requestId=${posts[0].requestId}`);
      if (failure === '另一端已回答') {
        expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue(answer);
        fireEvent.click(screen.getByRole('button', { name: '打开已有对话' }));
        await loadServerHistory();
        expect(historyReads).toBeGreaterThan(1);
      }
      if (failure === '服务端未提交') {
        expect(posts).toHaveLength(2);
        expect(posts[1]).toMatchObject(posts[0]);
      } else expect(posts).toHaveLength(1);
      expect(screen.getByText('完整回答。')).toBeInTheDocument();
      expect(screen.getByText('查看本次使用的笔记摘录')).toBeInTheDocument();
    },
  );

  it('temporarily collapses the prepared question and restores its actions without dismissing it', async () => {
    const question = {
      id: 'prepared-question', text: '你还想做管理吗？', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sourceNotes: [{ noteId: 'career', title: '之前的职业选择', noteDate: '2026-11-28T00:00:00.000Z' }],
    };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({ data: { experience: 'proactive', question } }) });
    render(<ChatPage />);
    await loadServerHistory();

    const card = screen.getByRole('region', { name: '回声' });
    const toggle = within(card).getByRole('button', { name: '收起' });
    toggle.focus();
    await act(async () => { fireEvent.click(toggle); });

    expect(card).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '功能说明' })).toBeVisible();
    expect(within(card).queryByRole('heading', { name: question.text })).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '继续查看' })).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(authFetch).not.toHaveBeenCalledWith(expect.stringContaining('/feedback'), expect.anything());

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByRole('heading', { name: question.text })).toBeVisible();
    expect(within(card).getByRole('link', { name: '之前的职业选择' })).toBeVisible();
    expect(within(card).getByRole('button', { name: '为什么问我' })).toBeVisible();
    fireEvent.click(within(card).getByRole('button', { name: '回答这个问题' }));
    expect(card).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent(question.text);
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    expect(composer).toHaveFocus();
    fireEvent.change(composer, { target: { value: '想了一半的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '返回问题卡片' }));
    expect(screen.getByRole('region', { name: '回声' })).toBeVisible();
    expect(composer).toHaveValue('想了一半的草稿');
  });

  it('browses four prepared questions in order without changing feedback or the draft', async () => {
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const questions = [
      '你想从哪一项调整开始？', '你想怎样安排游泳时间？', '你想保留哪一种阅读习惯？', '你会怎样安排下次复盘？',
    ].map((text, index) => ({
      id: 'question-' + (index + 1), text, expiresAt,
      sourceNotes: [{ noteId: 'source-' + (index + 1), title: '来源笔记 ' + (index + 1), noteDate: '2026-11-28T00:00:00.000Z' }],
    }));
    const replacement = { requestId: 'old-swap', action: 'replace', text: '旧版换题残留', canRestore: true };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({
      data: { experience: 'proactive', question: questions[0], questions, replacement },
    }) });
    render(<ChatPage />);
    await loadServerHistory();
    const card = screen.getByRole('region', { name: '回声' });
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    const questionArea = screen.getByRole('region', { name: '回声内容区' });
    expect(composer.compareDocumentPosition(questionArea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(questionArea).toContainElement(card);
    const pager = within(card).getByRole('navigation', { name: '浏览已准备的问题' });
    const firstQuestion = within(card).getByRole('heading', { name: questions[0].text });
    expect(pager.compareDocumentPosition(firstQuestion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(composer, { target: { value: '先保留这段草稿' } });

    expect(within(card).queryByText('回看原题')).not.toBeInTheDocument();
    expect(within(card).queryByText(replacement.text)).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '上一题' })).toBeDisabled();
    const readsBefore = readCurrentProactiveQuestion.mock.calls.length;
    const verifyQuestion = (index: number) => {
      const currentCard = screen.getByRole('region', { name: '回声' });
      expect(within(currentCard).getByText('第 ' + (index + 1) + ' / 4 题')).toBeVisible();
      expect(within(currentCard).getByRole('heading', { name: questions[index].text })).toBeVisible();
      expect(within(currentCard).getByRole('link', { name: '来源笔记 ' + (index + 1) })).toHaveAttribute(
        'href', '/notes?highlight=source-' + (index + 1),
      );
      for (const other of questions.filter(q => q.id !== questions[index].id)) {
        expect(within(currentCard).queryByRole('heading', { name: other.text })).not.toBeInTheDocument();
      }
    };
    verifyQuestion(0);
    for (const index of [1, 2, 3]) {
      fireEvent.click(screen.getByRole('button', { name: '下一题' }));
      verifyQuestion(index);
    }
    expect(screen.getByRole('button', { name: '下一题' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '上一题' }));
    verifyQuestion(2);
    expect(composer).toHaveValue('先保留这段草稿');
    expect(readCurrentProactiveQuestion).toHaveBeenCalledTimes(readsBefore);
    expect(authFetch).not.toHaveBeenCalledWith(expect.stringContaining('/feedback'), expect.anything());
  });

  it('keeps a single prepared question free of navigation and legacy swap history', async () => {
    const question = { id: 'only', text: '你想怎样调整节奏？', expiresAt: new Date(Date.now() + 300_000).toISOString() };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({
      data: { experience: 'proactive', question, questions: [question],
        replacement: { requestId: 'old-swap', text: '旧题', canRestore: true } },
    }) });
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('heading', { name: question.text })).toBeVisible();
    expect(screen.queryByRole('button', { name: '下一题' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '回看原题' })).not.toBeInTheDocument();
  });

  it('keeps the same question selected when the background worker prepares another one', async () => {
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const questions = ['你会怎么安排这周？', '你想怎样调整阅读节奏？', '下次小组复盘先聊什么？']
      .map((text, index) => ({ id: 'question-' + index, text, expiresAt }));
    const response = (ready: typeof questions) => ({
      ok: true, json: async () => ({ data: { experience: 'proactive', question: ready[0], questions: ready } }),
    });
    readCurrentProactiveQuestion.mockResolvedValue(response(questions.slice(0, 2)));
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    expect(screen.getByText('第 2 / 2 题')).toBeVisible();
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    fireEvent.change(composer, { target: { value: '先写几句' } });

    readCurrentProactiveQuestion.mockResolvedValue(response(questions));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByText('第 2 / 3 题')).toBeVisible();
    expect(screen.getByRole('heading', { name: questions[1].text })).toBeVisible();
    expect(screen.getByRole('button', { name: '下一题' })).toBeEnabled();
    expect(composer).toHaveValue('先写几句');
  });

  it.each([
    ['incorrect', '前提不对'],
    ['resolved', '这件事已想清楚'],
  ])('undoes %s feedback without exposing a second question under the card', async (action, label) => {
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const question = { id: 'hidden', text: '你想怎样调整工作安排？', expiresAt };
    const next = { id: 'next', text: '你想怎样安排运动？', expiresAt };
    const replacement = { requestId: 'feedback-request', action, text: question.text, canRestore: true };
    const response = (data: object) => ({ ok: true, json: async () => ({ data }) });
    readCurrentProactiveQuestion.mockResolvedValue(response({ experience: 'proactive', question, questions: [question, next] }));
    authFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/feedback')) return response({ replacement, question: next, questions: [next] });
      if (url.endsWith('/restore')) return response({ question, questions: [question, next] });
      return sessionsResponse([]);
    });
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('button', { name: label }));
    await loadServerHistory();
    expect(screen.getByRole('heading', { name: next.text })).toBeVisible();
    expect(screen.queryByText('回看原题')).not.toBeInTheDocument();
    expect(screen.queryByText(question.text)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '撤销反馈' }));
    await loadServerHistory();
    expect(screen.getByRole('heading', { name: question.text })).toBeVisible();
    expect(screen.getByRole('button', { name: '回答这个问题' })).toBeEnabled();
    expect(authFetch).toHaveBeenCalledWith('/api/chat/proactive-question/restore', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ requestId: replacement.requestId }),
    }));
  });

  it('answers a text-only legacy question from the same collection as other questions', async () => {
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const first = { id: 'first', text: '这是题组第一题？', expiresAt };
    const old = { id: 'old', text: '这是已保存的另一道题？', expiresAt, savedTextOnly: true };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({
      data: { experience: 'proactive', question: first, questions: [first, old] },
    }) });
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    expect(screen.getByRole('heading', { name: old.text })).toBeVisible();
    expect(screen.queryByRole('button', { name: '为什么问我' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '回答这个问题' }));
    expect(screen.getByRole('main')).toHaveTextContent(old.text);
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveFocus();
    expect(authFetch).not.toHaveBeenCalledWith('/api/chat/proactive-question/restore', expect.anything());
  });

  it('returns from an original note to the same prepared question and preserves the answer draft', async () => {
    const question = {
      id: 'prepared-question', text: '你还想做管理吗？', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sourceNotes: [{ noteId: 'career', title: '之前的职业选择', noteDate: '2026-11-28T00:00:00.000Z' }],
    };
    const first = { id: 'first', text: '另一道关于旅行的问题？', expiresAt: question.expiresAt };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({
      data: { experience: 'proactive', question: first, questions: [first, question] },
    }) });
    const original = render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.click(screen.getByRole('button', { name: '回答这个问题' }));
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), { target: { value: '先回看原笔记再写' } });
    fireEvent.click(screen.getByRole('link', { name: '之前的职业选择' }));
    expect(router.push).toHaveBeenCalledWith('/notes?highlight=career&fromQuestion=prepared-question');
    expect(readChatSourceReturn('user-1')).toMatchObject({
      questionId: question.id, noteId: 'career', answering: true, draft: '先回看原笔记再写',
    });
    original.unmount();
    searchParams.value = 'question=prepared-question';
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('main')).toHaveTextContent(question.text);
    expect(screen.getByRole('button', { name: '返回问题卡片' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('先回看原笔记再写');
    expect(readChatSourceReturn('user-1')).toBeNull();
  });

  it('restores the question area scroll position after browsing its original note', async () => {
    const question = {
      id: 'prepared-question', text: '你还想做管理吗？', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      sourceNotes: [{ noteId: 'career', title: '之前的职业选择', noteDate: '2026-11-28T00:00:00.000Z' }],
    };
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({
      data: { experience: 'proactive', question, questions: [question] },
    }) });
    const original = render(<ChatPage />);
    await loadServerHistory();
    const questionArea = screen.getByRole('region', { name: '回声内容区' });
    questionArea.scrollTop = 110;
    fireEvent.click(within(questionArea).getByRole('link', { name: '之前的职业选择' }));
    expect(router.push).toHaveBeenCalledWith('/notes?highlight=career&fromQuestion=prepared-question');
    expect(readChatSourceReturn('user-1')).toMatchObject({ questionId: question.id, answering: false, scrollTop: 110 });

    original.unmount();
    searchParams.value = 'question=prepared-question';
    render(<ChatPage />);
    await loadServerHistory();
    const restoredArea = screen.getByRole('region', { name: '回声内容区' });
    expect(within(restoredArea).getByRole('heading', { name: question.text })).toBeVisible();
    expect(restoredArea.scrollTop).toBe(110);
  });

  it('preserves the draft as ordinary chat when the original question is no longer current', async () => {
    rememberChatSourceReturn({ kind: 'question', userId: 'user-1', questionId: 'old', noteId: 'career',
      answering: true, draft: '原来的草稿', scrollTop: 0 });
    searchParams.value = 'question=old';
    readCurrentProactiveQuestion.mockResolvedValue({ ok: true, json: async () => ({ data: { experience: 'proactive',
      question: { id: 'new', text: '另一个问题', expiresAt: new Date(Date.now() + 60_000).toISOString() } } }) });
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('原来的草稿');
    expect(screen.queryByRole('region', { name: '回声' })).not.toBeInTheDocument();
  });

  it('registers current real history with the workspace without rendering a second history column', async () => {
    const registerChatNavigation = vi.fn((_value: unknown) => vi.fn());
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    const workspace = { registerChatNavigation } as unknown as WorkspaceContextValue;
    render(<WorkspaceContext.Provider value={workspace}><ChatPage /></WorkspaceContext.Provider>);
    expect(screen.queryByRole('complementary', { name: '聊天历史' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '主导航' })).not.toBeInTheDocument();
    expect(registerChatNavigation.mock.calls.at(-1)?.[0]).toMatchObject({ sessions: [history], currentSessionId: '' });
  });

  it('loads the real session requested by the URL, including an empty note binding', async () => {
    searchParams.value = 'session=note-bound';
    authFetch.mockResolvedValue(sessionsResponse([{ id: 'note-bound', title: '选中的笔记', sourceNoteId: 'note-1', messages: [] }, history]));
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('region', { name: '正在讨论' })).toHaveTextContent('选中的笔记');
    expect(screen.getByText('围绕这篇笔记提问')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '选中的笔记' })).not.toBeInTheDocument();
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(authFetch.mock.calls.some(([url]) => url === '/api/chat/robot/intro')).toBe(false);
  });

  it('shows an invalid explicit session without opening a different history', async () => {
    searchParams.value = 'session=missing';
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
  });

  it('restores B, its draft and its position after selecting it from URL A and visiting its source (F1)', async () => {
    searchParams.value = 'session=history-1';
    const source = { noteId: 'source-b', title: 'B的来源', content: 'B的原文' };
    const other: IChat = { id: 'history-2', title: '对话B', messages: [{ role: 'user', content: 'B的历史' }], relatedNotes: [source] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history, other]));
    authFetch.mockResolvedValue(sessionsResponse([history, other]));
    const page = render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '对话B' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'B的草稿' } });
    (screen.getByRole('main').firstElementChild as HTMLElement).scrollTop = 286;
    fireEvent.click(screen.getByRole('button', { name: /B的来源/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();

    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('button', { name: '对话B' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('B的历史')).toBeInTheDocument();
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('B的草稿');
    expect((screen.getByRole('main').firstElementChild as HTMLElement).scrollTop).toBe(286);
  });

  it('deleting explicit A restores automatic B with draft and scroll after its source round trip (final F2)', async () => {
    searchParams.value = 'session=history-1';
    const other: IChat = { id: 'history-2', title: '对话B', sourceNoteId: 'source-b', messages: [{ role: 'user', content: 'B的历史' }], relatedNotes: [{ noteId: 'source-b', title: 'B的来源', content: 'B的原文' }] };
    let serverSessions = [history, other];
    authFetch.mockImplementation(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'DELETE') { serverSessions = [other]; return { ok: true }; }
      return sessionsResponse(serverSessions);
    });
    const page = render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '删除对话：上次的对话' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.getByRole('button', { name: '对话B' })).toHaveAttribute('aria-current', 'page');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '删除A后B的草稿' } });
    (screen.getByRole('main').firstElementChild as HTMLElement).scrollTop = 312;
    fireEvent.click(within(screen.getByRole('region', { name: '正在讨论' })).getByRole('link', { name: /B的来源/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('textbox')).toHaveValue('删除A后B的草稿');
    expect(screen.getByText('B的历史')).toBeInTheDocument();
    expect((screen.getByRole('main').firstElementChild as HTMLElement).scrollTop).toBe(312);
    expect(searchParams.value).toBe('');
  });

  it('successful deletion of another history preserves the active explicit URL (final F2)', async () => {
    searchParams.value = 'session=history-1';
    const other: IChat = { id: 'history-2', title: '对话B', messages: [{ role: 'user', content: 'B的历史' }] };
    authFetch.mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'DELETE' ? { ok: true } : sessionsResponse([history, other]));
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '删除对话：对话B' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.queryByRole('button', { name: '对话B' })).not.toBeInTheDocument();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    expect(searchParams.value).toBe('session=history-1');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('retains explicit URL on failed delete, then clears it when deleting the last session and can send fresh (final F2)', async () => {
    searchParams.value = 'session=history-1';
    let failDelete = true;
    authFetch.mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'DELETE' ? { ok: !failDelete, json: async () => ({ message: '删除失败' }) } : sessionsResponse([history]));
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.click(screen.getByRole('button', { name: '删除对话：上次的对话' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(searchParams.value).toBe('session=history-1');
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    failDelete = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(searchParams.value).toBe('');
    expect(screen.getByText('今天，想从哪里聊起？')).toBeInTheDocument();
    authFetch.mockResolvedValueOnce(committedResponse({ id: 'new-after-delete', title: '新对话', messages: [{ role: 'user', content: '新的问题' }, { role: 'assistant', content: '删除后新回答' }] }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(screen.getByText('删除后新回答')).toBeInTheDocument();
    const request = authFetch.mock.calls.find(([url]) => url === '/api/chat');
    expect(JSON.parse(request![1].body).sessionId).toBeUndefined();
  });

  it('validates a cached explicit session against the loaded server history and blocks sending when stale (F2)', async () => {
    searchParams.value = 'session=history-1';
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    authFetch.mockResolvedValue(sessionsResponse([]));
    render(<ChatPage />);
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    await loadServerHistory();
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '失效来源下的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(authFetch.mock.calls.filter(([url]) => url === '/api/chat')).toHaveLength(0);
    expect(screen.getByRole('textbox')).toHaveValue('失效来源下的问题');
  });

  it('isolates an invalid URL change from the previously selected A until deliberate selection (F3)', async () => {
    searchParams.value = 'session=history-1';
    const page = render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    searchParams.value = 'session=missing-b';
    page.rerender(<ChatPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上次的对话' })).not.toHaveAttribute('aria-current');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '只给B的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(authFetch.mock.calls.filter(([url]) => url === '/api/chat')).toHaveLength(0);
    expect(screen.getByRole('textbox')).toHaveValue('只给B的问题');

    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    authFetch.mockResolvedValueOnce(committedResponse({ ...history, messages: [...history.messages, { role: 'user', content: '只给B的问题' }, { role: 'assistant', content: '选择A后的回答' }] }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    const request = authFetch.mock.calls.find(([url]) => url === '/api/chat');
    expect(JSON.parse(request![1].body).sessionId).toBe('history-1');
    expect(screen.getByText('选择A后的回答')).toBeInTheDocument();

    // Browser history may revisit the same failed URL after a deliberate choice.
    searchParams.value = 'session=missing-b';
    page.rerender(<ChatPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');
    expect(screen.queryByText('选择A后的回答')).not.toBeInTheDocument();
  });

  it('leaves the failed entry state when missing changes to plain /chat and sends a new conversation (F4)', async () => {
    searchParams.value = 'session=history-1';
    const page = render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    searchParams.value = 'session=missing';
    page.rerender(<ChatPage />);
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');

    searchParams.value = '';
    vi.mocked(noteDiscoveries.availability).mockResolvedValue({available:false});
    page.rerender(<ChatPage />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上次的对话' })).not.toHaveAttribute('aria-current');
    authFetch.mockImplementation(async (url: string) => url === '/api/chat'
      ? committedResponse({ id: 'plain-new', title: '新的普通对话', messages: [{ role: 'user', content: '普通入口的新问题' }, { role: 'assistant', content: '全新回答' }] })
      : sessionsResponse([history]));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '普通入口的新问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    const requests = authFetch.mock.calls.filter(([url]) => url === '/api/chat');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0][1].body)).toEqual({ messages: [{ role: 'user', content: '普通入口的新问题' }] });
    expect(screen.getByText('全新回答')).toBeInTheDocument();
  });

  it('projects waiting and failure onto the request conversation after switching to B', async () => {
    let finish!: (response: unknown) => void;
    const other = { ...history, id: 'history-2', title: '对话B', messages: [{ role: 'user' as const, content: 'B的历史' }] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history, other]));
    authFetch.mockImplementation((url: string) => url === '/api/chat' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(sessionsResponse([history, other])));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A的新问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    fireEvent.click(screen.getByRole('button', { name: '对话B' }));
    expect(screen.getByRole('textbox')).not.toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('另一段对话正在回复');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'B的未发送草稿' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(authFetch.mock.calls.filter(([url]) => url === '/api/chat')).toHaveLength(1);
    expect(screen.getByRole('textbox')).toHaveValue('B的未发送草稿');
    await act(async () => { finish({ ok: false, json: async () => ({ error: '来源笔记已删除' }) }); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('B的历史')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    expect(screen.getByRole('alert')).toHaveTextContent('来源笔记已删除');
    expect(screen.getByText('A的新问题')).toBeInTheDocument();
  });

  it('deletes selected chats together and only retries the failed chats', async () => {
    searchParams.value = 'session=history-1';
    const second = { ...history, id: 'history-2', title: '对话B' };
    const third = { ...history, id: 'history-3', title: '对话C' };
    const attempts: string[] = [];
    let failSecond = true;
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method !== 'DELETE') return sessionsResponse([history, second, third]);
      attempts.push(url);
      return { ok: !(url.endsWith('/history-2') && failSecond), json: async () => ({}) };
    });
    render(<ChatPage />);
    await loadServerHistory();

    fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '对话B' }));
    fireEvent.click(screen.getByRole('button', { name: '删除所选' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('删除这 2 段对话');
    expect(attempts).toEqual([]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });

    expect(screen.getByRole('alert')).toHaveTextContent('已删除 1 段，1 段删除失败');
    expect(screen.queryByRole('checkbox', { name: '上次的对话', hidden: true })).not.toBeInTheDocument();
    expect(searchParams.value).toBe('');

    failSecond = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '对话B' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '对话C' })).not.toBeChecked();
    expect(attempts).toEqual(['/api/chat/history-1', '/api/chat/history-2', '/api/chat/history-2']);
    expect(JSON.parse(localStorage.getItem('chat_sessions_user-1') || '[]').map((session: IChat) => session.id)).toEqual(['history-3']);
  });

  it('retains real history and confirmation after a failed deletion, then retries', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    authFetch.mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'DELETE' ? { ok: false, json: async () => ({}) } : sessionsResponse([history]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '删除对话：上次的对话' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('删除失败');
    expect(screen.getByRole('button', { name: '上次的对话' })).toBeInTheDocument();
    authFetch.mockResolvedValue({ ok: true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上次的对话' })).not.toBeInTheDocument();
  });

  it('restricts deletion by the active request identity after switching conversations', async () => {
    let finishReply!: (response: unknown) => void;
    let finishDelete!: (response: unknown) => void;
    const other = { ...history, id: 'history-2', title: '对话B', messages: [{ role: 'user' as const, content: 'B的历史' }] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history, other]));
    authFetch.mockImplementation((url: string, options?: RequestInit) => url === '/api/chat'
      ? new Promise(resolve => { finishReply = resolve; })
      : options?.method === 'DELETE' ? new Promise(resolve => { finishDelete = resolve; }) : Promise.resolve(sessionsResponse([history, other])));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    fireEvent.click(screen.getByRole('button', { name: '对话B' }));
    fireEvent.click(screen.getByRole('button', { name: '删除对话：上次的对话' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('AI 正在回复');
    expect(authFetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '删除对话：对话B' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
    expect(screen.getByRole('button', { name: '删除中…' })).toBeDisabled();
    expect(screen.getByText('B的历史')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '对话B' })).toBeInTheDocument();
    expect(authFetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1);
    await act(async () => { finishDelete({ ok: true }); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '对话B' })).not.toBeInTheDocument();
    await act(async () => { finishReply(committedResponse({ ...history, messages: [{ role: 'user', content: 'A的问题' }, { role: 'assistant', content: 'A的回答' }] })); });
    expect(screen.getByText('A的回答')).toBeInTheDocument();
  });

  it('keeps workspace registration stable while only the draft or context container changes', () => {
    const registerChatNavigation = vi.fn((_value: unknown) => vi.fn());
    const workspace = { registerChatNavigation } as unknown as WorkspaceContextValue;
    const page = render(<WorkspaceContext.Provider value={workspace}><ChatPage /></WorkspaceContext.Provider>);
    const registered = registerChatNavigation.mock.calls.length;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '尚未发送' } });
    page.rerender(<WorkspaceContext.Provider value={{ ...workspace }}><ChatPage /></WorkspaceContext.Provider>);
    expect(registerChatNavigation).toHaveBeenCalledTimes(registered);
  });

  it('opens a new conversation when cached history is available', () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    render(<ChatPage />);

    expectNewConversation();
    // Entering the page must not persist another empty conversation.
    expect(JSON.parse(localStorage.getItem('chat_sessions_user-1')!)).toEqual([history]);
  });

  it('binds the care entry to its selected note and uses server snapshots for the first answer', async () => {
    const snapshot = { noteId: 'note-1', title: '学习安排', contentText: '周三20分钟；周日25分钟。', revision: 4, updatedAt: '2026-10-18T01:00:00.000Z', hasImages: false };
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/chat/robot/intro') return { ok: true, json: async () => ({ data: { noteId: 'note-1', noteTitle: '学习安排', snippet: '周三20分钟', aiOpening: '聊聊学习安排。' } }) };
      if (url === '/api/chat/save') return { ok: true, json: async () => ({ data: { sessionId: 'care-1' } }) };
      if (url === '/api/chat') return committedResponse({
        id: 'care-1', title: '学习安排', sourceNoteId: 'note-1',
        messages: [{ role: 'assistant', content: '聊聊学习安排。' }, { role: 'user', content: '下周怎么安排？' }, { role: 'assistant', content: '从周三20分钟开始。', sourceSnapshot: snapshot }],
      });
      return sessionsResponse([]);
    });
    render(<ChatPage />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '从这条笔记聊起' })); });

    const selection = screen.getByRole('region', { name: '正在讨论' });
    expect(screen.getByRole('region', { name: '笔记原文' })).toHaveTextContent('学习安排');
    expect(selection).toHaveTextContent('从一条笔记聊起');
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveAttribute('placeholder', '接着聊聊你的想法，也可以问点别的…');
    expect(screen.queryByRole('region', { name: '相关笔记' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /相关笔记/ })).not.toBeInTheDocument();
    expect(screen.queryByText('本次回答依据')).not.toBeInTheDocument();
    expect(JSON.parse(authFetch.mock.calls.find(([url]) => url === '/api/chat/save')![1].body).sourceNoteId).toBe('note-1');
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), { target: { value: '下周怎么安排？' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

    // 绑定笔记的顶部已标明正在讨论哪篇笔记，回答底部不再重复来源标题与版本。
    expect(screen.queryByText('本次回答依据')).not.toBeInTheDocument();
    expect(screen.getByText('查看本次使用的笔记原文')).toBeInTheDocument();
    expect(screen.queryByText(/版本/)).not.toBeInTheDocument();
    expect(screen.getByText('周三20分钟；周日25分钟。')).toBeInTheDocument();
    // Committed history no longer contains message-level care metadata.
    // Keep the opening identity without using a later answer's snapshot as its excerpt.
    expect(screen.queryByRole('region', { name: 'AI 开场提问' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '笔记原文' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: '正在讨论' })).toHaveTextContent('学习安排');
    expect(screen.getByRole('region', { name: '正在讨论' })).not.toHaveTextContent('从一条笔记聊起');
    expect(JSON.parse(authFetch.mock.calls.find(([url]) => url === '/api/chat')![1].body)).toMatchObject({ sessionId: 'care-1', sourceNoteId: 'note-1' });
    expect(JSON.parse(localStorage.getItem('chat_sessions_user-1')!).find((session: IChat) => session.id === 'care-1').messages.at(-1).sourceSnapshot).toEqual(snapshot);
  });

  it('keeps only other notes in the bound conversation sidebar and drawer, with matching counts', () => {
    const sourceNote = { noteId: 'source-1', title: '正在讨论的安排', content: '每周学习20分钟。', matchType: 'care_source' };
    const otherNote = { noteId: 'other-1', title: '另一条学习线索', content: '周末复盘。', score: 0.9 };
    const bound: IChat = {
      id: 'bound-1', title: '已绑定的对话', sourceNoteId: sourceNote.noteId,
      messages: [{ role: 'assistant', content: '你想从哪里开始？', relatedNotes: [sourceNote] }],
      relatedNotes: [sourceNote, otherNote],
    };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([bound]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '已绑定的对话' }));

    expect(screen.getByRole('region', { name: '笔记原文' })).toHaveTextContent(sourceNote.title);
    const sidebar = screen.getByRole('region', { name: '相关笔记' });
    expect(within(sidebar).queryByRole('button', { name: new RegExp(sourceNote.title) })).not.toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: new RegExp(otherNote.title) })).toBeInTheDocument();
    expect(within(sidebar).getByRole('heading', { name: /相关笔记\s*1/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /相关笔记\s*1/ }));
    const drawer = screen.getByRole('dialog', { name: '相关笔记' });
    expect(within(drawer).queryByRole('button', { name: new RegExp(sourceNote.title) })).not.toBeInTheDocument();
    expect(within(drawer).getByRole('heading', { name: /相关笔记\s*1/ })).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: new RegExp(otherNote.title) }));
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    expect(router.push).toHaveBeenCalledWith('/notes?highlight=other-1&fromChat=bound-1');
  });

  it('resets the bound opener when starting an ordinary new conversation', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习安排', content: '每周学习20分钟。', matchType: 'care_source' };
    const bound: IChat = {
      id: 'bound-1', title: '已绑定的对话', sourceNoteId: sourceNote.noteId,
      messages: [{ role: 'assistant', content: '你想从哪里开始？', relatedNotes: [sourceNote] }],
      relatedNotes: [sourceNote],
    };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([bound]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '已绑定的对话' }));
    expect(screen.getByRole('region', { name: '正在讨论' })).toHaveTextContent('从一条笔记聊起');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开启新对话' })); });

    expect(screen.getByText('今天，想从哪里聊起？')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '正在讨论' })).not.toBeInTheDocument();
    expect(screen.queryByText('你想从哪里开始？')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '相关笔记' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveAttribute('placeholder', '输入您的问题...');
    const sessions = JSON.parse(localStorage.getItem('chat_sessions_user-1')!) as IChat[];
    expect(sessions.find(session => session.messages.length === 0)).not.toHaveProperty('sourceNoteId');
    expect(sessions.find(session => session.id === bound.id)?.sourceNoteId).toBe(sourceNote.noteId);
  });

  it('shows a rejected care save without presenting a successfully selected source', async () => {
    authFetch.mockImplementation(async (url: string) => url === '/api/chat/robot/intro'
      ? { ok: true, json: async () => ({ data: { noteId: 'deleted-1', noteTitle: '已删除的安排', snippet: '旧片段', aiOpening: '聊聊旧安排。' } }) }
      : { ok: false, json: async () => ({ message: '来源笔记已删除，请选择其他笔记' }) });
    render(<ChatPage />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '从这条笔记聊起' })); });

    expect(screen.getByRole('alert')).toHaveTextContent('来源笔记已删除');
    expect(screen.queryByRole('region', { name: '正在讨论' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '从这条笔记聊起' })).toBeInTheDocument();
  });

  it('clears the submitted question as soon as the stream is accepted', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    let resolveChatRequest!: (response: { ok: boolean; body: null }) => void;
    authFetch.mockImplementation((url: string) => {
      if (url === '/api/chat') return new Promise(resolve => { resolveChatRequest = resolve; });
      return Promise.resolve(sessionsResponse([history]));
    });
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    fireEvent.change(composer, { target: { value: '先把这个问题发出去' } });

    try {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

      expect(composer).toHaveValue('');
      expect(screen.getByRole('textbox', { name: '聊天消息' })).toBeDisabled();
    } finally {
      await act(async () => { resolveChatRequest({ ok: true, body: null }); });
    }
  });

  it('does not clear a later draft when the accepted question eventually commits', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    let resolveChatRequest!: (response: ReturnType<typeof committedResponse>) => void;
    authFetch.mockImplementation((url: string) => {
      if (url === '/api/chat') return new Promise(resolve => { resolveChatRequest = resolve; });
      return Promise.resolve(sessionsResponse([history]));
    });
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    fireEvent.change(composer, { target: { value: '先发出的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

    fireEvent.change(composer, { target: { value: '后来写下的草稿' } });
    try {
      await act(async () => {
        resolveChatRequest(committedResponse({
          ...history,
          messages: [...history.messages, { role: 'user', content: '先发出的问题' }, { role: 'assistant', content: '回答' }],
        }));
        await Promise.resolve();
      });

      expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('后来写下的草稿');
    } finally {
      if (resolveChatRequest) await act(async () => { resolveChatRequest(committedResponse(history)); });
    }
  });

  it('does not replace a later draft with the failed question when the request fails', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    let resolveChatRequest!: (response: { ok: false; json: () => Promise<{ message: string }> }) => void;
    authFetch.mockImplementation((url: string) => {
      if (url === '/api/chat') return new Promise(resolve => { resolveChatRequest = resolve; });
      return Promise.resolve(sessionsResponse([history]));
    });
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    const composer = screen.getByRole('textbox', { name: '聊天消息' });
    fireEvent.change(composer, { target: { value: '需要重试的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

    fireEvent.change(composer, { target: { value: '后来写下的草稿' } });
    await act(async () => {
      resolveChatRequest({ ok: false, json: async () => ({ message: 'AI 服务暂不可用' }) });
      await Promise.resolve();
    });

    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('后来写下的草稿');
    expect(screen.getByRole('alert')).toHaveTextContent('AI 服务暂不可用');
  });

  it('does not restore the failed question after the user switches conversations', async () => {
    const otherHistory: IChat = { id: 'history-2', title: '另一个话题', messages: [{ role: 'user', content: '另一个会话' }] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history, otherHistory]));
    let resolveChatRequest!: (response: { ok: false; json: () => Promise<{ message: string }> }) => void;
    authFetch.mockImplementation((url: string) => {
      if (url === '/api/chat') return new Promise(resolve => { resolveChatRequest = resolve; });
      return Promise.resolve(sessionsResponse([history, otherHistory]));
    });
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), { target: { value: '只属于旧会话的问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

    fireEvent.click(screen.getByRole('button', { name: '另一个话题' }));
    await act(async () => {
      resolveChatRequest({ ok: false, json: async () => ({ message: 'AI 服务暂不可用' }) });
      await Promise.resolve();
    });

    expect(screen.getByRole('button', { name: '另一个话题' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('');
  });

  it('restores a bound historical source and retains the question when that source cannot be read', async () => {
    const bound: IChat = { ...history, sourceNoteId: 'note-1', relatedNotes: [{ noteId: 'note-1', title: '学习安排' }] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([bound]));
    authFetch.mockImplementation(async (url: string) => url === '/api/chat'
      ? { ok: false, status: 404, json: async () => ({ message: '来源笔记无法读取，请检查权限' }) }
      : sessionsResponse([bound]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    expect(screen.getByRole('region', { name: '正在讨论' })).toHaveTextContent('学习安排');
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), { target: { value: '保留这个问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });

    expect(screen.getByRole('alert')).toHaveTextContent('检查权限');
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('保留这个问题');
    const saved = JSON.parse(localStorage.getItem('chat_sessions_user-1')!)[0] as IChat;
    expect(saved.messages.at(-1)).toEqual({ role: 'user', content: '保留这个问题' });
    expect(screen.queryByText('本次回答依据')).not.toBeInTheDocument();
  });

  it('stays in a new conversation when server history arrives later', async () => {
    render(<ChatPage />);
    await loadServerHistory();

    expectNewConversation();
  });

  it('returns to a new conversation after leaving a selected historical conversation', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();

    page.unmount();
    render(<ChatPage />);
    await loadServerHistory();

    expectNewConversation();
  });

  it.each(['sidebar', 'message', 'drawer', 'explicit-url'] as const)('restores the same conversation, draft, and reading position after opening a %s source', async (source) => {
    if (source === 'explicit-url') searchParams.value = 'session=history-1';
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    const sourcedHistory: IChat = {
      ...history,
      messages: [...history.messages, { role: 'assistant', content: '这是相关的讨论', relatedNotes: [sourceNote] }],
      relatedNotes: [sourceNote],
    };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([sourcedHistory]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    const scroller = screen.getByRole('main').firstElementChild as HTMLElement;
    scroller.scrollTop = 240;
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), { target: { value: '这个限制下该怎么安排？' } });
    if (source === 'drawer') fireEvent.click(screen.getByRole('button', { name: /相关笔记/ }));
    fireEvent.click(source === 'message'
      ? screen.getByRole('link', { name: /学习时间限制/ })
      : screen.getAllByRole('button', { name: /学习时间限制/ }).at(-1)!);
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    expect(router.push).toHaveBeenCalledWith('/notes?highlight=source-1&fromChat=history-1');
    expect(readChatSourceReturn('user-1')).toMatchObject({ sessionId: 'history-1', sessionTitle: '上次的对话' });
    page.unmount();

    searchParams.value = 'session=history-1';
    render(<ChatPage />);
    await loadServerHistory();

    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上次的对话' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('textbox', { name: '聊天消息' })).toHaveValue('这个限制下该怎么安排？');
    expect((screen.getByRole('main').firstElementChild as HTMLElement).scrollTop).toBe(240);
  });

  it('previews a note without leaving the chat, overwriting its draft or storing a return snapshot', () => {
    const source = { noteId: 'preview-1', title: '查看这篇记录', content: '旧摘录' };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [source] }]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '继续写的草稿' } });
    const scroller = screen.getByRole('main').firstElementChild as HTMLElement;
    scroller.scrollTop = 240;
    const trigger = screen.getByRole('button', { name: /查看这篇记录/ });
    trigger.focus(); fireEvent.click(trigger);
    expect(screen.getByRole('button', { name: '关闭笔记' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '相关笔记' })).not.toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
    expect(readChatSourceReturn('user-1')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '关闭笔记' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('继续写的草稿');
    expect(scroller.scrollTop).toBe(240);
    expect(screen.getByRole('button', { name: /查看这篇记录/ })).toHaveFocus();
  });

  it('closes the note preview when selecting a different conversation', () => {
    const source = { noteId: 'preview-1', title: '查看这篇记录' };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [source] }, { id: 'other', title: '另一段对话', messages: [{ role: 'user', content: '另一个问题' }] }]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('button', { name: /查看这篇记录/ }));
    fireEvent.click(screen.getByRole('button', { name: '另一段对话' }));
    expect(screen.queryByRole('button', { name: '关闭笔记' })).not.toBeInTheDocument();
    expect(screen.getByText('另一个问题')).toBeInTheDocument();
  });

  it('waits for uncached history before restoring the source conversation', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [sourceNote] }]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('button', { name: /学习时间限制/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();
    localStorage.clear();

    render(<ChatPage />);
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    await loadServerHistory();

    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上次的对话' })).toHaveAttribute('aria-current', 'page');
  });

  it('preserves the restored reading position when the server adds messages missing from cache', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    const cachedHistory = { ...history, relatedNotes: [sourceNote] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([cachedHistory]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    (screen.getByRole('main').firstElementChild as HTMLElement).scrollTop = 240;
    fireEvent.click(screen.getByRole('button', { name: /学习时间限制/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();
    authFetch.mockResolvedValue(sessionsResponse([{ ...cachedHistory, messages: [...history.messages, { role: 'assistant', content: '服务端补载的回答' }] }]));
    // jsdom has no layout; model the observable effect of scrolling the end anchor into view.
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: function(this: HTMLElement) {
        const scroller = this.closest('main')?.firstElementChild as HTMLElement | undefined;
        if (scroller) scroller.scrollTop = 10000;
      },
    });

    render(<ChatPage />);
    await loadServerHistory();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });

    expect(screen.getByText('服务端补载的回答')).toBeInTheDocument();
    expect((screen.getByRole('main').firstElementChild as HTMLElement).scrollTop).toBe(240);
  });

  it('keeps an explicit new conversation after returning from a source', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [sourceNote] }]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('button', { name: /学习时间限制/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();
    const returnedPage = render(<ChatPage />);
    await loadServerHistory();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开启新对话' })); });
    returnedPage.unmount();

    render(<ChatPage />);
    await loadServerHistory();
    expectNewConversation();
  });

  it('restores a source visit with development strict effects enabled', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [sourceNote] }]));
    const page = render(<StrictMode><ChatPage /></StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('button', { name: /学习时间限制/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();

    render(<StrictMode><ChatPage /></StrictMode>);
    await loadServerHistory();
    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
  });

  it('does not replace a deliberate selection while the source history is still loading', async () => {
    const sourceNote = { noteId: 'source-1', title: '学习时间限制', content: '周三只能学习20分钟。', score: 1 };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([{ ...history, relatedNotes: [sourceNote] }]));
    const page = render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    fireEvent.click(screen.getByRole('button', { name: /学习时间限制/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开完整笔记' }));
    page.unmount();
    const otherHistory: IChat = { id: 'history-2', title: '另一个话题', messages: [{ role: 'user', content: '我选择了另一个话题' }] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([otherHistory]));
    authFetch.mockResolvedValue(sessionsResponse([history, otherHistory]));

    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '另一个话题' }));
    await loadServerHistory();

    expect(screen.getByText('我选择了另一个话题')).toBeInTheDocument();
    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
  });

  it('keeps a deliberately selected history conversation when history refreshes', async () => {
    const otherHistory = { ...history, id: 'history-2', title: '另一个话题', messages: [] };
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    authFetch.mockResolvedValue(sessionsResponse([otherHistory, history]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    await loadServerHistory();

    expect(screen.getByText('这是历史消息')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上次的对话' })).toHaveAttribute('aria-current', 'page');
  });

  it('starts a new conversation from history without losing it to a refresh', async () => {
    localStorage.setItem('chat_sessions_user-1', JSON.stringify([history]));
    render(<ChatPage />);
    fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '开启新对话' }));
    });
    await loadServerHistory();

    expectNewConversation();
  });

  it('keeps the first sent message in its new conversation after server commit', async () => {
    render(<ChatPage />);
    await loadServerHistory();
    const committed: IChat = {
      id: 'new-server-id', title: '今天的新话题',
      messages: [
        { role: 'user', content: '今天的新问题' },
        { role: 'assistant', content: '新问题的回答' },
      ],
    };
    authFetch.mockResolvedValueOnce(committedResponse(committed));
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), {
      target: { value: '今天的新问题' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    });

    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(screen.getByText('今天的新问题')).toBeInTheDocument();
    expect(screen.getByText('新问题的回答')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今天的新话题' })).toHaveAttribute('aria-current', 'page');
    const request = authFetch.mock.calls.find(([url]) => url === '/api/chat');
    expect(JSON.parse(request![1].body)).toEqual({
      messages: [{ role: 'user', content: '今天的新问题' }],
    });
  });

  it.each([
    { selection: 'the new conversation', selectHistory: false },
    { selection: 'a deliberately selected historical conversation', selectHistory: true },
  ])('keeps $selection selected when history arrives during the first reply', async ({ selectHistory }) => {
    let finishReply!: (response: ReturnType<typeof committedResponse>) => void;
    authFetch.mockImplementation((url: string) => url === '/api/chat'
      ? new Promise((resolve) => { finishReply = resolve; })
      : Promise.resolve(sessionsResponse([history])));
    render(<ChatPage />);
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), {
      target: { value: '今天的新问题' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    });
    await loadServerHistory();
    if (selectHistory) {
      fireEvent.click(screen.getByRole('button', { name: '上次的对话' }));
    }
    await act(async () => {
      finishReply(committedResponse({
        id: 'new-server-id', title: '今天的新话题',
        messages: [
          { role: 'user', content: '今天的新问题' },
          { role: 'assistant', content: '新问题的回答' },
        ],
      }));
    });

    if (selectHistory) {
      expect(screen.getByText('这是历史消息')).toBeInTheDocument();
      expect(screen.queryByText('新问题的回答')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '上次的对话' })).toHaveAttribute('aria-current', 'page');
    } else {
      expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
      expect(screen.getByText('新问题的回答')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '今天的新话题' })).toHaveAttribute('aria-current', 'page');
    }
  });

  it('clears a failed note opening error when an ordinary turn succeeds', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/chat/robot/intro') return { ok: true, json: async () => ({ data: { noteId: 'deleted-1', noteTitle: '已删除的安排', snippet: '旧片段', aiOpening: '聊聊旧安排。' } }) };
      if (url === '/api/chat/save') return { ok: false, json: async () => ({ message: '来源笔记已删除，请选择其他笔记' }) };
      if (url === '/api/chat') return committedResponse({ id: 'ordinary-success', title: '普通成功对话', messages: [{ role: 'user', content: '普通问题' }, { role: 'assistant', content: '普通回答已成功保存' }] });
      return sessionsResponse([]);
    });
    render(<ChatPage />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '从这条笔记聊起' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('来源笔记已删除');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '普通问题' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(screen.getByText('普通回答已成功保存')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('retries a failed explicit history read without losing the draft and sends to its confirmed binding', async () => {
    searchParams.value = 'session=newly-saved';
    authFetch.mockResolvedValue({ ok: false, json: async () => ({ message: '暂时不可用' }) });
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留的问题' } });
    expect(screen.getByRole('alert')).toHaveTextContent('对话历史');
    const bound: IChat = { id: 'newly-saved', title: '新笔记讨论', sourceNoteId: 'note-1', messages: [] };
    let finishRetry!: (response: ReturnType<typeof sessionsResponse>) => void;
    authFetch.mockImplementation((url: string) => url === '/api/chat/sessions'
      ? new Promise(resolve => { finishRetry = resolve; })
      : Promise.resolve(committedResponse({ ...bound, messages: [{ role: 'user', content: '保留的问题' }, { role: 'assistant', content: '绑定问题已回答' }] })));
    fireEvent.click(screen.getByRole('button', { name: '重试加载对话' }));
    expect(screen.getByRole('button', { name: '正在重试…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '正在重试…' }));
    expect(authFetch.mock.calls.filter(([url]) => url === '/api/chat/sessions')).toHaveLength(2);
    expect(screen.getByRole('textbox')).toHaveValue('保留的问题');
    await act(async () => { finishRetry(sessionsResponse([bound])); });
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(screen.getByText('绑定问题已回答')).toBeInTheDocument();
    const request = authFetch.mock.calls.find(([url]) => url === '/api/chat');
    expect(JSON.parse(request![1].body)).toMatchObject({ sessionId: 'newly-saved', sourceNoteId: 'note-1' });
  });

  it('keeps a draft after repeated history failure, then treats a successful missing record as invalid', async () => {
    searchParams.value = 'session=missing';
    authFetch.mockResolvedValue({ ok: false, json: async () => ({ message: 'offline' }) });
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '等待恢复的草稿' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试加载对话' })); });
    expect(screen.getByRole('textbox')).toHaveValue('等待恢复的草稿');
    expect(screen.getByRole('button', { name: '重试加载对话' })).toBeEnabled();
    authFetch.mockResolvedValue(sessionsResponse([]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试加载对话' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('无法打开这段对话');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送消息' })); });
    expect(authFetch.mock.calls.some(([url]) => url === '/api/chat')).toBe(false);
    expect(screen.getByRole('textbox')).toHaveValue('等待恢复的草稿');
  });

  it('preserves a new committed conversation when an earlier history request resolves last', async () => {
    let finishHistory!: (response: ReturnType<typeof sessionsResponse>) => void;
    authFetch.mockImplementation((url: string) => url === '/api/chat/sessions'
      ? new Promise((resolve) => { finishHistory = resolve; })
      : Promise.resolve(committedResponse({
        id: 'new-server-id', title: '今天的新话题',
        messages: [
          { role: 'user', content: '今天的新问题' },
          { role: 'assistant', content: '新问题的回答' },
        ],
      })));
    render(<ChatPage />);
    await loadServerHistory();
    fireEvent.change(screen.getByRole('textbox', { name: '聊天消息' }), {
      target: { value: '今天的新问题' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    });
    await act(async () => { finishHistory(sessionsResponse([history])); });

    expect(screen.queryByText('这是历史消息')).not.toBeInTheDocument();
    expect(screen.getByText('新问题的回答')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今天的新话题' })).toHaveAttribute('aria-current', 'page');
    expect(JSON.parse(localStorage.getItem('chat_sessions_user-1')!).map((session: IChat) => session.id))
      .toContain('new-server-id');
  });
  it('opens the authoritative discovery action session and displays all snapshots with the correct scope', async () => {
    const snapshot={noteId:'n1',title:'来源一',contentText:'原文一',revision:2,updatedAt:'2026-11-17T00:00:00Z',hasImages:false};
    const bound: IChat={id:'discovery-real',title:'已选择的行动',sourceMode:'multi_note_discovery',discoveryId:'finding',selectedSourceIds:['n1','n2'],messages:[{role:'user',content:'推进选中行动'},{role:'assistant',content:'已直接推进，不再重复询问',sourceSnapshots:[snapshot,{...snapshot,noteId:'n2',title:'来源二',revision:4}]}]};
    searchParams.value = 'session=discovery-real';
    authFetch.mockImplementation(async () => sessionsResponse([history, bound]));
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByText('已直接推进，不再重复询问')).toBeInTheDocument();
    expect(screen.getByRole('textbox',{name:'聊天消息'})).toHaveValue('');
    expect(screen.getAllByRole('region',{name:'本次回答依据'})).toHaveLength(2);
    expect(screen.getByText(/从笔记发现继续/)).toBeInTheDocument();
    expect(screen.queryByText(/如需围绕笔记提问/)).toBeNull();
    expect(noteDiscoveries.availability).not.toHaveBeenCalled();
  });

  it('keeps the composer available and does not admit discoveries from a new chat', async () => {
    vi.mocked(noteDiscoveries.availability).mockResolvedValue({available:true});
    render(<ChatPage />);
    await loadServerHistory();
    expect(screen.getByRole('textbox',{name:'聊天消息'})).toBeVisible();
    expect(screen.queryByRole('button',{name:/查看发现/})).not.toBeInTheDocument();
    expect(noteDiscoveries.availability).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it.each(['另一份编辑中的草稿',''])('retries the frozen failed question while preserving a different current draft %j', async draft => {
    const bound:IChat={id:'retry-bound',title:'发现对话',sourceMode:'multi_note_discovery',messages:[]};
    searchParams.value='session=retry-bound';
    const frame=(data:unknown)=>{let done=false;return {ok:true,body:{getReader:()=>({read:async()=>done?{done:true}:(done=true,{done:false,value:new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)}),cancel:async()=>{},releaseLock:()=>{}})}};};
    authFetch.mockImplementation(async(url:string,options?:RequestInit)=>{
      if(url==='/api/chat'){
        const body=JSON.parse(options!.body as string);
        if(body.retryOfRequestId) return committedResponse({...bound,messages:[{role:'user',content:'不可变的原问题'},{role:'assistant',content:'同一次明确重试的已保存回答'}]});
        return frame({error:'预算不足',code:'CHAT_BUDGET_EXHAUSTED',retryEligible:true,requestId:'failed-original'});
      }
      return sessionsResponse([bound]);
    });
    render(<ChatPage />);await loadServerHistory();
    fireEvent.change(screen.getByRole('textbox',{name:'聊天消息'}),{target:{value:'不可变的原问题'}});
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'发送消息'}));});
    expect(screen.getByRole('button',{name:'额度恢复后重新尝试这次提问'})).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox',{name:'聊天消息'}),{target:{value:draft}});
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'额度恢复后重新尝试这次提问'}));});
    const calls=authFetch.mock.calls.filter(([url])=>url==='/api/chat');
    const retry=JSON.parse(calls[1][1].body);
    expect(retry.messages.at(-1)).toEqual({role:'user',content:'不可变的原问题'});
    expect(retry.retryOfRequestId).toBe('failed-original');
    expect(screen.getByRole('textbox',{name:'聊天消息'})).toHaveValue(draft);
    expect(screen.getByText('同一次明确重试的已保存回答')).toBeInTheDocument();
  });

});
