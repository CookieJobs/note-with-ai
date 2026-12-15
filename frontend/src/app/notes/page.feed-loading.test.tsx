/*
Input: 真实 NotesPage/useNotes/WorkspaceRoot 与受控笔记服务响应
Output: 验证列表加载、失败、空库、分页和个人页的请求边界
Pos: notes 列表和个人页的加载回归；修改时同步 README。
*/
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NotesPage from './page';
import WorkspaceRoot from '../../components/workspace/WorkspaceRoot';

const mocks = vi.hoisted(() => ({ pathname: '/notes', fetch: vi.fn(), router: { push: vi.fn(), replace: vi.fn() } }));
vi.mock('next/navigation', () => ({ usePathname: () => mocks.pathname, useSearchParams: () => new URLSearchParams(), useRouter: () => mocks.router }));
vi.mock('../../utils/auth', () => ({ getUser: () => ({ id: 'notes-user', username: '笔记列表用户' }), isAuthenticated: () => true, authFetch: mocks.fetch, logout: vi.fn() }));
// Isolate the note feed requests from discovery and calendar traffic.
vi.mock('../../services/noteDiscoveries', () => ({ noteDiscoveries: { list: async () => ({
  items: [], available: false, automaticEnabled: false, timeZone: 'Asia/Shanghai', run: { status: 'idle' },
}) } }));
vi.mock('./components/NotesCalendar', () => ({ default: () => null }));
vi.mock('../../services/inspirationService', () => ({ getUnviewedInspirationCount: async () => 0 }));
vi.mock('../../hooks/useInspirationSettings', () => ({ useInspirationSettings: () => ({ settings: null, loading: false, saving: false, error: null, refetch: vi.fn(), setEnabled: vi.fn() }) }));

const note = { _id: 'real-note', title: '真实服务笔记', content: '正文', contentText: '正文', createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z', revision: 1 };
const reply = (notes = [note]) => ({ ok: true, json: async () => ({ success: true, data: { notes, pageInfo: { hasMore: notes.length > 0, nextCursor: notes.length ? 'older-notes' : null } } }) });
function deferred() {
  let resolve!: (value: ReturnType<typeof reply>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReturnType<typeof reply>>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(path = '/notes') {
  mocks.pathname = path;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const tree = () => <QueryClientProvider client={client}><WorkspaceRoot>{mocks.pathname === '/notes' ? <NotesPage /> : <main>其他工作区页面</main>}</WorkspaceRoot></QueryClientProvider>;
  const view = render(tree());
  return { client, go: (path: string) => { mocks.pathname = path; view.rerender(tree()); } };
}

beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear();
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('真实笔记列表与个人页的请求边界', () => {
  it('首屏 GET 未完成就打开个人页时，不发起第二次笔记列表请求', async () => {
    const first = deferred();
    mocks.fetch.mockReturnValueOnce(first.promise).mockResolvedValue(reply());
    const page = setup();
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('正在加载笔记…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '导入旧笔记' })).not.toBeInTheDocument();
    page.go('/profile');
    expect(screen.getByRole('main')).toHaveTextContent('其他工作区页面');
    expect(screen.queryByRole('region', { name: '最近笔记' })).not.toBeInTheDocument();
    expect(page.client.getQueryData(['notes'])).toBeUndefined();
    await act(async () => first.resolve(reply([])));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('首次 GET 失败时展示重试，打开个人页也不重试笔记请求', async () => {
    const first = deferred();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.fetch.mockReturnValueOnce(first.promise).mockResolvedValue(reply());
    const page = setup();
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    await act(async () => first.reject(new Error('首屏读取失败')));
    expect(await screen.findByRole('alert')).toHaveTextContent('加载失败');
    expect(screen.queryByRole('button', { name: '导入旧笔记' })).not.toBeInTheDocument();
    page.go('/profile');
    expect(screen.queryByRole('region', { name: '最近笔记' })).not.toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('响应缺少笔记数组时显示重试，不进入首次引导', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: {} }) });
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('加载失败');
    expect(screen.queryByRole('button', { name: '导入旧笔记' })).toBeNull();
  });

  it('服务端确认空库后离开不重复读取最近记录', async () => {
    mocks.fetch.mockResolvedValue(reply([]));
    const page = setup();
    await screen.findByText('从一个想法开始');
    await waitFor(() => expect(page.client.getQueryState(['notes'])?.status).toBe('success'));
    page.go('/profile');
    expect(screen.queryByRole('complementary', { name: '工作区侧栏' })).not.toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('从个人页返回笔记后按需加载首屏并保留分页', async () => {
    mocks.fetch.mockResolvedValue(reply());
    const page = setup('/profile');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(page.client.getQueryData(['notes'])).toBeUndefined();
    page.go('/notes');
    expect(await screen.findByRole('button', { name: '加载更早的笔记' })).toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
