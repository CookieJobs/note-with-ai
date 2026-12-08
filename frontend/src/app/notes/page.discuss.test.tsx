import React, { Suspense } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceContextValue } from '../../components/workspace/WorkspaceContext';
import NotesPage from './page';
import ChatPage from '../chat/page';
import type { IChat, IMessage } from '../../types';

const mocks = vi.hoisted(() => ({
  query: 'highlight=source-note',
  userId: 'u1',
  router: { push: vi.fn(), replace: vi.fn() },
  fetch: vi.fn(),
  protect: vi.fn((action: () => void) => action()),
  notes: [{
    _id: 'source-note', title: '', content: '保存过的正文', contentText: '保存过的正文', contentJson: null,
    revision: 3, createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
  }, {
    _id: 'other-note', title: '另一篇笔记', content: '另一篇正文', contentText: '另一篇正文', contentJson: null,
    revision: 1, createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
  }],
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, usePathname: () => '/notes', useSearchParams: () => new URLSearchParams(mocks.query) }));
vi.mock('next/dynamic', () => ({ default: (loader: () => Promise<{ default: React.ComponentType }>) => { const Lazy = React.lazy(loader); return (props: Record<string, unknown>) => <Suspense fallback={<p>加载视图</p>}><Lazy {...props} /></Suspense>; } }));
vi.mock('../../utils/auth', () => ({
  authFetch: mocks.fetch, isAuthenticated: () => true, getUser: () => ({ id: mocks.userId }), logout: vi.fn(),
}));
vi.mock('./hooks/useAuthGuard', () => ({ useAuthGuard: () => ({ id: mocks.userId }) }));
vi.mock('./hooks/useNotes', () => ({ NoteWriteConflict: class extends Error {}, useNotes: () => ({ notes: mocks.notes, isLoading: false, isSuccess: true, createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), refreshRecommendCache: vi.fn(), refetchNotes: vi.fn(), loadMoreNotes: vi.fn(), hasMoreNotes: false, isLoadingMore: false }) }));
const context: WorkspaceContextValue = { navigate: vi.fn(), requestAction: mocks.protect, registerEditor: vi.fn(() => vi.fn()), setRecentNotes: vi.fn() };
const page = () => <WorkspaceContext.Provider value={context}><NotesPage /></WorkspaceContext.Provider>;
const mount = () => render(page());
let history: IChat[];
let disconnect: 'before' | 'after' | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('innerWidth', 1440);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  localStorage.clear();
  sessionStorage.clear();
  history = [];
  disconnect = undefined;
  mocks.query = 'highlight=source-note';
  mocks.userId = 'u1';
  mocks.protect.mockImplementation(action => action());
  mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url === '/api/chat/sessions') return Response.json({ success: true, data: { sessions: history } });
    if (url !== '/api/chat') return new Response(null, { status: 404 });
    const { messages, sessionId, sourceNoteId, requestId } = JSON.parse(String(options?.body));
    const saved = history.find(chat => chat.id === sessionId);
    const content = messages.at(-1).content;
    const sourceSnapshot = { noteId: sourceNoteId, title: '来源笔记', contentText: '保存过的正文', revision: 3, updatedAt: '2026-10-24T00:00:00Z', hasImages: false };
    const nextMessages: IMessage[] = [...(saved?.messages ?? []),
      { role: 'user', content, noteTurnRequestId: requestId },
      { role: 'assistant', content: '回复：' + content, sourceSnapshot }];
    const session: IChat = { id: sessionId ?? 'server-chat', sourceNoteId, title: '来源笔记讨论', messages: nextMessages };
    if (disconnect === 'before') {
      disconnect = undefined;
      return new Response('data: {"chunk":"没有保存的片段"}\n\n');
    }
    history = [session, ...history.filter(chat => chat.id !== session.id)];
    if (disconnect === 'after') {
      disconnect = undefined;
      return new Response('data: {"chunk":"最后一帧丢失"}\n\n');
    }
    return new Response('data: ' + JSON.stringify({ type: 'committed', session }) + '\n\n');
  });
});
afterEach(() => vi.unstubAllGlobals());

async function openDiscussion() {
  fireEvent.click(await screen.findByRole('button', { name: '和 AI 讨论' }));
  const panel = await screen.findByRole('complementary', { name: '笔记讨论' });
  const textbox = await within(panel).findByRole('textbox', { name: '聊天消息' });
  return { panel, textbox };
}

function send(panel: HTMLElement, textbox: HTMLElement, content: string) {
  fireEvent.change(textbox, { target: { value: content } });
  fireEvent.click(within(panel).getByRole('button', { name: '发送消息' }));
}

describe('笔记讨论侧栏', () => {
  it('opens beside the source and commits one conversation shared with the AI chat tab', async () => {
    const view = mount();
    const { panel, textbox } = await openDiscussion();
    expect(within(screen.getByRole('article', { name: '笔记阅读' })).getByText('保存过的正文')).toBeInTheDocument();
    expect(history).toHaveLength(0);
    expect(mocks.fetch.mock.calls.some(([url]) => url === '/api/chat/save' || url === '/api/chat')).toBe(false);
    expect(mocks.router.push).not.toHaveBeenCalled();

    send(panel, textbox, '第一问');
    await within(panel).findByText('回复：第一问');
    // 笔记就在旁边：不在回答底部重复来源标题、版本号和可展开原文。
    expect(within(panel).queryByText('本次回答依据')).not.toBeInTheDocument();
    expect(within(panel).queryByText('查看本次使用的笔记原文')).not.toBeInTheDocument();
    expect(within(panel).queryByText(/版本/)).not.toBeInTheDocument();
    send(panel, textbox, '继续追问');
    await within(panel).findByText('回复：继续追问');
    expect(history).toHaveLength(1);
    expect(history[0].sourceNoteId).toBe('source-note');
    expect(history[0].messages).toHaveLength(4);
    fireEvent.click(within(panel).getByRole('button', { name: '在 AI 对话中打开' }));
    expect(mocks.router.push).toHaveBeenCalledWith('/chat?session=server-chat', { scroll: false });

    view.unmount();
    mocks.query = 'session=server-chat';
    render(<ChatPage />);
    expect(await screen.findByRole('button', { name: /^来源笔记讨论$/ }, { timeout: 2500 })).toBeInTheDocument();
    expect(await screen.findByText('回复：第一问')).toBeInTheDocument();
    expect(screen.getByText('回复：继续追问')).toBeInTheDocument();
    // AI 对话页里笔记不在屏上：保留一行可展开的当轮原文，但不重复标题和版本。
    expect(screen.queryByText('本次回答依据')).not.toBeInTheDocument();
    expect(screen.getAllByText('查看本次使用的笔记原文')).toHaveLength(2);
    expect(screen.queryByText(/版本/)).not.toBeInTheDocument();
  });

  it('keeps the question available after an interrupted reply and retries without an extra history row', async () => {
    mount();
    const { panel, textbox } = await openDiscussion();
    disconnect = 'before';
    send(panel, textbox, '要保留的问题');
    expect(await within(panel).findByRole('alert')).toBeInTheDocument();
    expect(textbox).toHaveValue('要保留的问题');
    expect(within(panel).queryByText('没有保存的片段')).not.toBeInTheDocument();
    expect(history).toHaveLength(0);
    expect(within(panel).queryByRole('button', { name: '在 AI 对话中打开' })).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: '发送消息' }));
    await within(panel).findByText('回复：要保留的问题');
    const ids = mocks.fetch.mock.calls.filter(([url]) => url === '/api/chat').map(([, opts]) => JSON.parse(opts.body).requestId);
    expect(ids).toEqual([expect.any(String), ids[0]]);
    expect(history).toHaveLength(1);
  });

  it('recovers a saved reply after the browser misses the commit confirmation', async () => {
    const view = mount();
    const { panel, textbox } = await openDiscussion();
    disconnect = 'after';
    send(panel, textbox, '确认保存状态');
    await within(panel).findByRole('alert');
    view.unmount();
    mount();
    const reopened = await openDiscussion();
    expect(within(reopened.panel).getByText('回复：确认保存状态')).toBeInTheDocument();
    expect(reopened.textbox).toHaveValue('');
    expect(history).toHaveLength(1);
  });

  it('resumes the latest user-led discussion and keeps a draft after leaving the note', async () => {
    history = [
      { id: 'empty', sourceNoteId: 'source-note', title: '旧空记录', messages: [] },
      { id: 'opening', sourceNoteId: 'source-note', title: '旧开场', messages: [{ role: 'assistant', content: '旧开场内容' }] },
      { id: 'real', sourceNoteId: 'source-note', title: '讨论', messages: [{ role: 'user', content: '已保存的提问' }, { role: 'assistant', content: '已保存的回复' }] },
    ];
    const view = mount();
    const { panel, textbox } = await openDiscussion();
    expect(within(panel).getByText('已保存的回复')).toBeInTheDocument();
    expect(within(panel).queryByText('旧开场内容')).not.toBeInTheDocument();
    fireEvent.change(textbox, { target: { value: '未发送的草稿' } });
    fireEvent.click(within(panel).getByRole('button', { name: '关闭笔记讨论' }));
    expect(screen.queryByRole('complementary', { name: '笔记讨论' })).not.toBeInTheDocument();
    view.unmount();
    mount();
    expect((await openDiscussion()).textbox).toHaveValue('未发送的草稿');
  });

  it('keeps a reply running when the panel is closed and shows the same discussion after reopening', async () => {
    mount();
    const { panel, textbox } = await openDiscussion();
    const sendResponse = mocks.fetch.getMockImplementation()!;
    let finish!: () => void;
    mocks.fetch.mockImplementation((url, options) => url === '/api/chat'
      ? new Promise(resolve => { finish = () => resolve(sendResponse(url, options)); })
      : sendResponse(url, options));
    send(panel, textbox, '后台继续');
    fireEvent.click(within(panel).getByRole('button', { name: '关闭笔记讨论' }));
    await act(async () => { finish(); });
    expect(history).toHaveLength(1);
    const reopened = await openDiscussion();
    expect(within(reopened.panel).getByText('回复：后台继续')).toBeInTheDocument();
  });

  it('does not reopen a discussion from the previous account after switching away and back', async () => {
    const view = mount();
    await openDiscussion();
    mocks.userId = 'u2'; view.rerender(page());
    mocks.userId = 'u1'; view.rerender(page());
    await waitFor(() => expect(screen.queryByRole('complementary', { name: '笔记讨论' })).not.toBeInTheDocument());
  });
});
