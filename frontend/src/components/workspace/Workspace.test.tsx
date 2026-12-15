vi.mock('../../services/proactiveQuestions', () => ({
  proactiveQuestionEndpoint: '/api/chat/proactive-question',
  readProactiveQuestionPreferences: async () => ({ ok: true, json: async () => ({ data: { automaticEnabled: true, feedback: [] } }) }),
}));
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState, Suspense } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkspaceRoot from './WorkspaceRoot';
import { useWorkspace, type WorkspaceChatNavigation, type WorkspaceContextValue } from './WorkspaceContext';

const { pathname, push, back, readUser, unread, profileSave, fetchNotes } = vi.hoisted(() => ({
  pathname: vi.fn(), push: vi.fn(), back: vi.fn(), readUser: vi.fn(), unread: vi.fn(), profileSave: vi.fn(), fetchNotes: vi.fn(),
}));
vi.mock('next/navigation', () => ({ usePathname: pathname, useRouter: () => ({ push, back }) }));
vi.mock('../../utils/auth', () => ({ getUser: readUser, logout: vi.fn(), authFetch: fetchNotes }));
vi.mock('../../app/notes/components/NotesCalendar', () => ({ default: () => null }));
vi.mock('../../services/inspirationService', () => ({ getUnviewedInspirationCount: unread }));
vi.mock('../../hooks/useInspirationSettings', () => ({ useInspirationSettings: () => ({ settings: { enabled: false }, loading: false, saving: false, error: null, refetch: vi.fn(), setEnabled: vi.fn() }) }));
vi.mock('../../services/userService', () => ({ updateProfile: profileSave, changePassword: vi.fn() }));

const selectChat = vi.fn(), newChat = vi.fn();
const chatNavigation: WorkspaceChatNavigation = { sessions: [{ id: 'c1', title: '一段真实历史', messages: [{ role: 'user', content: '问题' }] }], currentSessionId: 'c1', isClient: true, onSessionSelect: selectChat, onNewSession: newChat, onDeleteSession: vi.fn(), onDeleteSessions: vi.fn() };
let workspaceValue: WorkspaceContextValue | null = null;
function WorkspaceProbe() {
  const workspace = useWorkspace(); workspaceValue = workspace;
  useEffect(() => workspace?.registerChatNavigation?.(chatNavigation), [workspace?.registerChatNavigation]);
  return <><input aria-label="业务草稿" defaultValue="保留它" /><button onClick={() => workspace?.openSettings?.('inspiration')}>打开灵感设置</button><button onClick={() => workspace?.openSettings?.('account')}>打开账户设置</button></>;
}
beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  pathname.mockReturnValue('/notes');
  localStorage.setItem('user', JSON.stringify({ id: 'u1', username: '测试用户', email: 'test@example.com', createdAt: '2026-10-20' }));
  readUser.mockImplementation(() => JSON.parse(localStorage.getItem('user') || 'null'));
  unread.mockResolvedValue(0);
  fetchNotes.mockReset();
});

describe('首次切换主导航', () => {
  it('路由阻塞时立即选中目标，连续点击以后一次为准', async () => {
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    let ready = false;
    function DelayedRoute() {
      const [route, setRoute] = useState('/notes');
      push.mockImplementation(setRoute);
      if (route !== '/notes' && !ready) throw wait;
      pathname.mockReturnValue(route);
      return <WorkspaceRoot><main>{route}</main></WorkspaceRoot>;
    }
    render(<Suspense fallback={null}><DelayedRoute /></Suspense>);
    for (const name of ['AI 对话', '灵感']) {
      const link = screen.getByRole('link', { name });
      fireEvent.click(link);
      expect(link).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('status')).toHaveTextContent('正在加载' + name);
      expect(document.querySelector('#workspace-content')).toHaveAttribute('aria-busy', 'true');
    }
    await act(async () => { ready = true; resume(); await wait; });
    expect(screen.getByRole('main')).toHaveTextContent('/inspiration');
    expect(screen.queryByRole('status')).toBeNull();
    push.mockReset();
  });

  it('用户确认离开草稿前保持笔记选中', () => {
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    workspaceValue!.registerEditor({
      isDirty: () => true, isSaving: () => false, save: async () => false, discard: vi.fn(),
    });
    fireEvent.click(screen.getByRole('link', { name: 'AI 对话' }));
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: '笔记' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: '灵感' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }));
    expect(push).toHaveBeenCalledWith('/inspiration');
  });
});

describe('工作区边界与外观', () => {
  it('protects a note draft on Profile entry and returns via browser history', () => {
    const view = render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    const sidebar = screen.getByRole('complementary', { name: '工作区侧栏' });
    workspaceValue!.registerEditor({
      isDirty: () => true, isSaving: () => false, save: async () => false, discard: vi.fn(),
    });
    fireEvent.click(screen.getByRole('button', { name: '账户菜单' }));
    fireEvent.click(screen.getByRole('link', { name: '个人页面' }));
    expect(push).not.toHaveBeenCalled();
    expect(sidebar).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }));
    expect(push).toHaveBeenCalledExactlyOnceWith('/profile');

    pathname.mockReturnValue('/profile');
    view.rerender(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    expect(sidebar).not.toBeInTheDocument();
    expect(document.getElementById('workspace-content')).toHaveFocus();
    act(() => workspaceValue!.returnFromProfile!());
    expect(back).toHaveBeenCalledOnce();
  });

  it.each([
    { label: 'another account', persisted: { id: 'u2', username: '另一账户', email: 'other@example.com', createdAt: '2026-10-20' } },
    { label: 'a cleared identity', persisted: null },
  ])('ignores a delayed profile response when the persistent user becomes $label', async ({ persisted }) => {
    let resolve!: (user: Record<string, string>) => void;
    profileSave.mockReturnValue(new Promise<Record<string, string>>(r => { resolve = r; }));
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '打开账户设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑资料' }));
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: '账户A的新名字' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    // Shared storage can change in another tab without a local route/settings change.
    if (persisted) localStorage.setItem('user', JSON.stringify(persisted));
    else localStorage.removeItem('user');
    await act(async () => resolve({ id: 'u1', username: '账户A的迟到响应', email: 'test@example.com' }));
    expect(JSON.parse(localStorage.getItem('user') || 'null')).toEqual(persisted);
    expect(workspaceValue!.user).toEqual(persisted);
    expect(screen.getByRole('button', { name: '账户菜单' })).toHaveTextContent(persisted?.username || '我的账户');
    expect(screen.queryByText('账户A的迟到响应')).not.toBeInTheDocument();
  });
  it('publishes the accepted account data to the shared identity and current user cache', async () => {
    profileSave.mockResolvedValue({ id: 'u1', username: '服务端名字', email: 'test@example.com', avatar: 'preset:02' });
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '打开账户设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑资料' }));
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: '请求的名字' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑资料' })).not.toBeInTheDocument());
    expect(within(screen.getByRole('dialog', { name: '设置' })).getByText('服务端名字')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('user') || '{}')).toMatchObject({ id: 'u1', username: '服务端名字', avatar: 'preset:02' });
    fireEvent.click(screen.getByRole('button', { name: '返回工作区' }));
    expect(screen.getByRole('button', { name: '账户菜单' })).toHaveTextContent('服务端名字');
    expect(screen.getByRole('button', { name: '账户菜单' }).querySelector('img')).toHaveAttribute('src', '/avatars/profile-preset-02.svg');
  });
  it('does not replace an open dirty account session through another workspace action', async () => {
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '打开账户设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑资料' }));
    fireEvent.change(screen.getByRole('textbox', { name: '用户名' }), { target: { value: '未保存名字' } });
    act(() => workspaceValue!.openAccountDialog!('password'));
    expect(screen.getByRole('dialog', { name: '编辑资料' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '修改密码' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '用户名' })).toHaveValue('未保存名字');
  });
  it.each(['/notes', '/inspiration'])('omits the sidebar create actions on %s', path => {
    pathname.mockReturnValue(path);
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    const sidebar = within(screen.getByRole('complementary', { name: '工作区侧栏' }));
    expect(sidebar.queryByRole('link', { name: '新建笔记' })).not.toBeInTheDocument();
    expect(sidebar.queryByRole('button', { name: '新建对话' })).not.toBeInTheDocument();
  });
  it('places the registered new-session action below navigation and inside chat history', async () => {
    pathname.mockReturnValue('/chat'); render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    const history = screen.getByRole('region', { name: '对话历史' });
    const inspiration = screen.getByRole('link', { name: '灵感' });
    const newSession = within(history).getByRole('button', { name: '新建对话' });
    const existingSession = await within(history).findByRole('button', { name: '一段真实历史' });
    expect(inspiration.compareDocumentPosition(newSession) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newSession.compareDocumentPosition(existingSession) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '新建对话' })).toHaveLength(1);
    fireEvent.click(existingSession);
    expect(selectChat).toHaveBeenCalledWith('c1');
    fireEvent.click(newSession);
    expect(newChat).toHaveBeenCalledOnce();
    expect(screen.queryByText('在对话页面查看和查找历史。')).not.toBeInTheDocument();
  });
  it('opens a requested settings category with the server controller while retaining the draft', async () => {
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '打开灵感设置' }));
    expect(await screen.findByRole('dialog', { name: '设置' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '定期为我寻找灵感' })).not.toBeChecked();
    expect(await screen.findByRole('switch', { name: /为我准备的问题/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '账户' }));
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByRole('button', { name: '修改密码' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '返回工作区' }));
    expect(screen.getByRole('textbox', { name: '业务草稿' })).toHaveValue('保留它');
  });
  it('keeps settings beneath the shared account dialog and returns without clearing the page', async () => {
    render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '打开账户设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑资料' }));
    expect(await screen.findByRole('dialog', { name: '编辑资料' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑资料' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '业务草稿' })).toHaveValue('保留它');
  });
  it('keeps a newer chat registration when an old effect releases', async () => {
    pathname.mockReturnValue('/chat'); render(<WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot>);
    let release!: () => void;
    act(() => { release = workspaceValue!.registerChatNavigation!({ ...chatNavigation, sessions: [] }); });
    act(() => { workspaceValue!.registerChatNavigation!(chatNavigation); release(); });
    expect(await screen.findByRole('button', { name: '一段真实历史' })).toBeInTheDocument();
  });
  it.each(['/auth', '/login', '/register', '/admin', '/admin/login', '/admin/users'])('%s 不加载工作区', (path) => {
    pathname.mockReturnValue(path);
    render(<WorkspaceRoot><div>原页面</div></WorkspaceRoot>);
    expect(screen.getByText('原页面')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: '主导航' })).not.toBeInTheDocument();
    expect(unread).not.toHaveBeenCalled();
  });

  it.each(['/notes', '/chat', '/inspiration'])('%s 有统一工作区与可折叠导航', async (path) => {
    pathname.mockReturnValue(path);
    await act(async () => { render(<WorkspaceRoot><div>业务内容</div></WorkspaceRoot>); });
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '收起侧栏' }));
    expect(screen.getByRole('button', { name: '展开侧栏' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AI 对话' })).toHaveAttribute('href', '/chat');
  });

  it('从其他页面的设置导入后保留草稿并使旧笔记列表缓存失效', async () => {
    pathname.mockReturnValue('/inspiration');
    const client = new QueryClient();
    client.setQueryData(['notes'], []);
    render(<QueryClientProvider client={client}><WorkspaceRoot><WorkspaceProbe /></WorkspaceRoot></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: '账户菜单' }));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const settings = screen.getByRole('dialog', { name: '设置' });
    fireEvent.click(within(settings).getByRole('button', { name: '导入笔记' }));
    const paste = await screen.findByRole('textbox', { name: '粘贴笔记' });
    fireEvent.change(paste, { target: { value: '昨天的读书笔记' } });
    fireEvent.click(screen.getByRole('button', { name: '预览笔记' }));
    fetchNotes.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { noteId: 'imported', duplicate: false } }) });
    fireEvent.click(screen.getByRole('button', { name: '确认导入 1 篇' }));
    fireEvent.click(await screen.findByRole('button', { name: '完成' }));
    expect(settings).toBeVisible();
    expect(client.getQueryState(['notes'])?.isInvalidated).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '返回工作区' }));
    expect(screen.getByRole('textbox', { name: '业务草稿' })).toHaveValue('保留它');
    expect(push).not.toHaveBeenCalled();
  });

  it('设置覆盖业务而不清空输入，偏好仅作用工作区', async () => {
    render(<WorkspaceRoot><input aria-label="业务草稿" defaultValue="未保存的文字" /></WorkspaceRoot>);
    fireEvent.click(screen.getByRole('button', { name: '账户菜单' }));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));
    fireEvent.click(screen.getByRole('button', { name: '大' }));
    const root = document.querySelector('[data-workspace]');
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(root).toHaveAttribute('data-reading-size', 'large');
    expect(document.documentElement).not.toHaveAttribute('data-theme');
    expect(document.documentElement).not.toHaveClass('dark');
    fireEvent.click(screen.getByRole('button', { name: '返回工作区' }));
    expect(screen.getByRole('textbox', { name: '业务草稿' })).toHaveValue('未保存的文字');
    await waitFor(() => expect(JSON.parse(localStorage.getItem('nwai.workspace.preferences.v1') || '{}').theme).toBe('dark'));
  });

  it('读取已保存主题，并以真实未读数更新徽标', async () => {
    localStorage.setItem('nwai.workspace.preferences.v1', JSON.stringify({ theme: 'dark' }));
    unread.mockResolvedValueOnce(2).mockResolvedValue(0);
    render(<WorkspaceRoot><div /></WorkspaceRoot>);
    await waitFor(() => expect(document.querySelector('[data-workspace]')).toHaveAttribute('data-theme', 'dark'));
    expect(await screen.findByLabelText('2 条新灵感')).toBeInTheDocument();
    window.dispatchEvent(new Event('inspiration-count-changed'));
    await waitFor(() => expect(screen.queryByLabelText('2 条新灵感')).not.toBeInTheDocument());
  });

  it('账户菜单 Escape 关闭后焦点回到入口', () => {
    render(<WorkspaceRoot><div /></WorkspaceRoot>);
    const trigger = screen.getByRole('button', { name: '账户菜单' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });
});
