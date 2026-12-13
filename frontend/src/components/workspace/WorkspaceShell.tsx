/*
Input: 普通页面、真实账户、最近笔记和未读灵感数
Output: 侧栏工作区、聊天历史与批量操作、上下文设置及编辑保护弹窗
Pos: frontend/src/components/workspace
Note: 修改时同步本目录 README。
*/
'use client';

import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition, type MouseEvent, type ReactNode } from 'react';
import { ChevronDown, FileText, LogOut, MessageCircle, PanelLeft, Plus, Settings, Sparkles, UserRound } from 'lucide-react';
import BrandIcon from '../brand/BrandIcon';
import { getUser, logout, type User } from '../../utils/auth';
import { getUnviewedInspirationCount } from '../../services/inspirationService';
import { WorkspaceContext, type WorkspaceAccountDialogKind, type WorkspaceChatNavigation, type WorkspaceSettingsTab } from './WorkspaceContext';
import { useWorkspaceNavigation } from './useWorkspaceNavigation';
import { useWorkspacePreferences } from './useWorkspacePreferences';
import { useWorkspaceRecentNotes } from './useWorkspaceRecentNotes';
import WorkspaceSettings from './WorkspaceSettings';
import ChatHistoryPanel from '../ChatHistoryPanel';
import WorkspaceAccountDialogs from '../../app/profile/components/WorkspaceAccountDialogs';
import { useInspirationSettings } from '../../hooks/useInspirationSettings';
import { resolveAvatarDisplay } from '../../app/profile/avatarPresets';
import styles from './Workspace.module.scss';

const NotesCalendar = dynamic(() => import('../../app/notes/components/NotesCalendar'), { ssr: false });

function WorkspaceAvatar({ user }: { user: User | null }) {
  const display = resolveAvatarDisplay(user?.avatar, user?.username || user?.email || 'N');
  const [failedSource, setFailedSource] = useState<string | null>(null);
  return <span className={styles.avatar}>{display.src && failedSource !== display.src ? <img src={display.src} alt="" onError={() => setFailedSource(display.src || null)} /> : display.initials}</span>;
}

const links = [{ href: '/notes', label: '笔记', Icon: FileText }, { href: '/chat', label: 'AI 对话', Icon: MessageCircle }, { href: '/inspiration', label: '灵感', Icon: Sparkles }];

export default function WorkspaceShell({ pathname, children }: { pathname: string; children: ReactNode }) {
  const navigation = useWorkspaceNavigation();
  const { preferences, setPreferences, storageError, theme } = useWorkspacePreferences();
  const [user, setUser] = useState<User | null>(null);
  const router = useRouter();
  const [switching, startSwitch] = useTransition();
  const [destination, setDestination] = useState<typeof links[number] | null>(null);
  const loadingTab = switching && destination?.href !== pathname ? destination : null;
  const visiblePath = loadingTab?.href ?? pathname;

  useEffect(() => {
    if (!user?.id || pathname !== '/notes' || !router.prefetch) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData) return;
    const warmTabs = () => {
      for (const { href } of links) {
        if (href !== pathname) router.prefetch(href);
      }
    };
    if (window.requestIdleCallback) {
      const id = window.requestIdleCallback(warmTabs);
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(warmTabs, 300);
    return () => window.clearTimeout(timer);
  }, [pathname, router, user?.id]);

  const isProfile = pathname.startsWith('/profile');
  const { recentNotes, setRecentNotes, status: recentStatus, retry: retryRecentNotes } = useWorkspaceRecentNotes(user?.id ?? null, isProfile ? pathname : null);
  const [count, setCount] = useState(0);
  const [notesCalendarVersion, setNotesCalendarVersion] = useState(0);
  const refreshNotesCalendar = useCallback(() => setNotesCalendarVersion(version => version + 1), []);
  const [accountOpen, setAccountOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<WorkspaceSettingsTab>('appearance');
  const [accountDialog, setAccountDialog] = useState<WorkspaceAccountDialogKind | null>(null);
  const accountDialogKindRef = useRef<WorkspaceAccountDialogKind | null>(null);
  const [chatNavigation, setChatNavigation] = useState<WorkspaceChatNavigation | null>(null);
  const chatRegistration = useRef<{ value: WorkspaceChatNavigation } | null>(null);
  const accountDialogFocus = useRef<HTMLElement | null>(null);
  const userRef = useRef(user); userRef.current = user;
  const inspirationSettings = useInspirationSettings(user?.id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [sidebarMotion, setSidebarMotion] = useState<'desktop' | 'drawer' | null>(null);
  const [noteEditorActive, setNoteEditorActive] = useState(false);
  const accountRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const restoreSettingsFocus = useRef<HTMLElement | null>(null);

  useEffect(() => { setUser(getUser()); }, [pathname, settingsOpen]);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 980px)');
    const update = () => {
      setNarrow(query.matches);
      setSidebarMotion(null);
      if (!query.matches) setDrawerOpen(false);
    };
    update(); query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!user?.id) return;
    let active = true;
    const refresh = () => { void getUnviewedInspirationCount().then(value => { if (active) setCount(value); }).catch(() => undefined); };
    refresh(); const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('inspiration-count-changed', refresh);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('inspiration-count-changed', refresh); };
  }, [user?.id]);
  useEffect(() => {
    if (!accountOpen) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') { setAccountOpen(false); accountRef.current?.focus(); } };
    const outside = (event: PointerEvent) => { if (!accountMenuRef.current?.contains(event.target as Node)) setAccountOpen(false); };
    document.addEventListener('keydown', dismiss); document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('keydown', dismiss); document.removeEventListener('pointerdown', outside); };
  }, [accountOpen]);
  useEffect(() => {
    const dialog = confirmRef.current;
    if (navigation.pending && dialog && !dialog.open) dialog.showModal();
    else if (!navigation.pending && dialog?.open) dialog.close();
  }, [navigation.pending]);
  useEffect(() => { setDrawerOpen(false); }, [pathname]);
  useEffect(() => {
    sidebarRef.current?.toggleAttribute('inert', noteEditorActive || (narrow && !drawerOpen));
  }, [noteEditorActive, narrow, drawerOpen]);
  useEffect(() => {
    if (noteEditorActive) setDrawerOpen(false);
  }, [noteEditorActive]);
  useEffect(() => {
    if (!drawerOpen) return;
    const sidebar = sidebarRef.current;
    const focused = document.activeElement as HTMLElement | null;
    sidebar?.querySelector<HTMLElement>('button')?.focus();
    const handle = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') { setDrawerOpen(false); focused?.focus(); }
      if (event.key !== 'Tab' || !sidebar) return;
      const elements = Array.from(sidebar.querySelectorAll<HTMLElement>('button:not(:disabled),a[href]')).filter(item => item.getClientRects().length);
      const first = elements[0], last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', handle);
    return () => { document.removeEventListener('keydown', handle); if (focused?.isConnected) focused.focus(); };
  }, [drawerOpen]);

  const { navigate, requestAction, registerEditor } = navigation;
  const registerChatNavigation = useCallback((value: WorkspaceChatNavigation) => {
    const registration = { value };
    chatRegistration.current = registration; setChatNavigation(value);
    return () => { if (chatRegistration.current === registration) { chatRegistration.current = null; setChatNavigation(null); } };
  }, []);
  const openSettings = useCallback((tab: WorkspaceSettingsTab = 'appearance') => {
    restoreSettingsFocus.current = accountRef.current; setSettingsTab(tab); setAccountOpen(false); setSettingsOpen(true);
  }, []);
  const openAccountDialog = useCallback((kind: WorkspaceAccountDialogKind) => {
    const open = () => {
      if (accountDialogKindRef.current) return;
      accountDialogKindRef.current = kind;
      accountDialogFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : accountRef.current;
      setAccountOpen(false); setAccountDialog(kind);
    };
    // Changing the password ends the login session, so resolve any note draft first.
    if (kind === 'password') requestAction(open);
    else open();
  }, [requestAction]);
  const updateAccount = useCallback((updated: User) => {
    const current = userRef.current;
    // Another tab may have switched/cleared the shared identity during this save.
    const persisted = getUser();
    if (persisted?.id !== current?.id) {
      userRef.current = persisted; setUser(persisted);
      return;
    }
    if (!current || current.id !== updated.id) return;
    const next = { ...current, ...updated };
    userRef.current = next; setUser(next);
    try { localStorage.setItem('user', JSON.stringify(next)); } catch { /* The server save remains valid if local cache is unavailable. */ }
  }, []);
  const [topbarBack, setTopbarBack] = useState<HTMLDivElement | null>(null);
  const [topbarActions, setTopbarActions] = useState<HTMLDivElement | null>(null);
  const context = useMemo(() => ({ navigate, requestAction, registerEditor, setRecentNotes, user, openSettings, openAccountDialog, registerChatNavigation, inspirationSettings, refreshNotesCalendar, topbarBack, topbarActions, setNoteEditorActive }), [navigate, requestAction, registerEditor, setRecentNotes, user, openSettings, openAccountDialog, registerChatNavigation, inspirationSettings, refreshNotesCalendar, topbarBack, topbarActions]);
  const closeSettings = () => { setSettingsOpen(false); };
  const mainRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const previousBounds = useRef<DOMRect | null>(null);

  // Capture the visible position even when reversing an unfinished transition.
  const setCollapsed = (collapsed: boolean) => {
    if (!narrow) {
      previousBounds.current = contentRef.current?.getBoundingClientRect() ?? null;
      setSidebarMotion('desktop');
    }
    setPreferences(previous => ({ ...previous, collapsed }));
  };
  useLayoutEffect(() => {
    const before = previousBounds.current;
    previousBounds.current = null;
    const main = mainRef.current;
    const content = contentRef.current;
    if (!before?.width || !main || !content || narrow || preferences.reduceMotion ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches || !main.animate) return;

    // Lay out the feed once at its destination. Include the optional topbar in the offset.
    const after = content.getBoundingClientRect();
    if (!after.width) return;
    // CSS shortens a transition when the user reverses it mid-flight.
    const transition = sidebarRef.current?.getAnimations().find(
      item => 'transitionProperty' in item && item.transitionProperty === 'width',
    );
    const duration = transition?.effect?.getComputedTiming().duration;
    if (typeof duration !== 'number' || duration < 1) return;
    const animation = main.animate([
      { transform: `translate(${before.left - after.left}px, ${before.top - after.top}px) scaleX(${before.width / after.width})` },
      { transform: 'none' },
    ], {
      duration,
      easing: getComputedStyle(main).getPropertyValue('--ws-sidebar-easing').trim(),
    });
    return () => animation.cancel();
  }, [preferences.collapsed, preferences.reduceMotion, narrow]);

  const collapseSidebar = () => {
    setCollapsed(true);
    setDrawerOpen(false);
  };
  const expandSidebar = () => {
    if (window.matchMedia('(max-width: 980px)').matches) {
      setSidebarMotion('drawer');
      setDrawerOpen(true);
    } else {
      setCollapsed(false);
    }
  };
  const interceptLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
    const link = event.target.closest('a');
    if (!link || link.target === '_blank' || link.hasAttribute('download')) return;
    const url = new URL(link.href, window.location.href);
    if (url.origin !== window.location.origin || link.getAttribute('href')?.startsWith('#')) return;
    event.preventDefault();
    setDrawerOpen(false);
    const tab = links.find(item => item.href === url.pathname);
    if (tab && !url.search && !url.hash && link.hasAttribute('data-workspace-tab')) {
      requestAction(() => {
        // Keep the selection urgent. Only the router update may suspend.
        setDestination(tab);
        startSwitch(() => router.push(tab.href));
      });
    } else {
      navigate(`${url.pathname}${url.search}${url.hash}`);
    }
  };

  return <WorkspaceContext.Provider value={context}>
    <div className={styles.root} data-workspace="" data-theme={theme} data-reading-size={preferences.readingSize} data-reduce-motion={preferences.reduceMotion || undefined} data-collapsed={preferences.collapsed} data-sidebar-motion={sidebarMotion || undefined} data-drawer-open={drawerOpen} data-note-editor-active={noteEditorActive || undefined} onClick={interceptLink}>
      <a className={styles.skip} href="#workspace-content">跳到主要内容</a>
      <button type="button" className={styles.scrim} tabIndex={-1} aria-label="关闭侧栏" aria-hidden={!drawerOpen || undefined} onClick={() => setDrawerOpen(false)} />
      <aside className={styles.sidebar} ref={sidebarRef} aria-label="工作区侧栏" aria-hidden={narrow && !drawerOpen || undefined} role={narrow && drawerOpen ? 'dialog' : undefined} aria-modal={narrow && drawerOpen || undefined}>
        <div className={styles.brandRow}><a href="/notes" className={styles.brand} aria-label="NoteWithAI 笔记首页"><span className={styles.brandMark}><BrandIcon size={29} /></span><span className={styles.expandedLabel}>NoteWithAI</span></a><button type="button" className={`${styles.iconButton} ${styles.collapse}`} aria-label="收起侧栏" onClick={collapseSidebar}><PanelLeft size={18} /></button></div>
        {isProfile && !loadingTab && <a href="/notes?compose=1" className={styles.newNote}><Plus size={18} strokeWidth={1.75} /><span className={styles.expandedLabel}>新建笔记</span></a>}
        <nav aria-label="主导航" className={styles.mainNav}>{links.map(({ href, label: itemLabel, Icon }) => <a key={href} data-workspace-tab="" href={href} title={itemLabel} aria-label={itemLabel} aria-current={visiblePath.startsWith(href) ? 'page' : undefined}><Icon size={18} strokeWidth={1.75} /><span className={styles.expandedLabel}>{itemLabel}</span>{href === '/inspiration' && count > 0 && <span className={styles.badge} aria-label={`${count} 条新灵感`}>{count > 99 ? '99+' : count}</span>}</a>)}</nav>
        {visiblePath.startsWith('/chat') ? (
          <section className={styles.chatSection} aria-label="对话历史">
            <button
              type="button"
              className={styles.newChat}
              aria-label="新建对话"
              disabled={!chatNavigation}
              onClick={() => { void chatNavigation?.onNewSession(); setDrawerOpen(false); }}
            >
              <Plus size={18} strokeWidth={1.75} />
              <span className={styles.expandedLabel}>新建对话</span>
            </button>
            <div className={`${styles.chatHistory} ${styles.expandedLabel}`}>
              {chatNavigation ? (
                <ChatHistoryPanel
                  key={user?.id}
                  embedded
                  {...chatNavigation}
                  onSessionSelect={id => { chatNavigation.onSessionSelect(id); setDrawerOpen(false); }}
                  onNewSession={() => { void chatNavigation.onNewSession(); setDrawerOpen(false); }}
                  onClose={() => setDrawerOpen(false)}
                />
              ) : <p data-workspace-loading="">正在加载对话历史…</p>}
            </div>
          </section>
        ) : visiblePath.startsWith('/notes') ? (
          <section className={`${styles.notesCalendar} ${styles.expandedLabel}`} aria-label="记录月历">
            <div className={styles.notesCalendarScroll}>
              <NotesCalendar userId={user?.id ?? null} version={notesCalendarVersion} />
            </div>
          </section>
        ) : isProfile && !loadingTab ? (
          <section className={`${styles.recent} ${styles.expandedLabel}`} aria-label="最近笔记">
            <h2>最近笔记</h2>
            {recentNotes.length ? <div>{recentNotes.map(note => <a key={note.id} href={note.href} title={note.title}>{note.title}</a>)}</div> : recentStatus === 'error' ? <>
              <p role="alert">最近笔记加载失败。</p>
              <button type="button" className={styles.button} aria-label="重试最近笔记" onClick={retryRecentNotes}>重试</button>
            </> : <p>{recentStatus === 'ready' ? '还没有笔记。' : recentStatus === 'idle' ? '登录后查看最近笔记。' : '正在加载最近笔记…'}</p>}
          </section>
        ) : null}
        <div className={styles.accountArea} ref={accountMenuRef}>
          {accountOpen && <div className={styles.accountMenu} id="workspace-account-menu"><div className={styles.accountDetails}><strong>{user?.username || '我的账户'}</strong><span>{user?.email}</span></div><a href="/profile" onClick={() => setAccountOpen(false)}><UserRound size={17} />个人页面</a><button type="button" onClick={() => openSettings()}><Settings size={17} />设置</button><button type="button" onClick={() => { setAccountOpen(false); requestAction(logout); }}><LogOut size={17} />退出登录</button></div>}
          <button ref={accountRef} type="button" className={styles.accountButton} aria-label="账户菜单" aria-expanded={accountOpen} aria-controls="workspace-account-menu" onClick={() => setAccountOpen(value => !value)}><WorkspaceAvatar user={user} /><span className={`${styles.accountCopy} ${styles.expandedLabel}`}><strong>{user?.username || '我的账户'}</strong><small>个人工作区</small></span><ChevronDown size={15} className={styles.expandedLabel} /></button>
        </div>
      </aside>
      <div ref={mainRef} className={styles.main} data-switching={loadingTab ? true : undefined}>
        <header className={styles.topbar}><button type="button" className={`${styles.iconButton} ${styles.expand}`} aria-label="展开侧栏" onClick={expandSidebar}><PanelLeft size={19} /></button>
          <div className={styles.topbarBack} ref={setTopbarBack} />
          <div className={styles.topbarActions} ref={setTopbarActions} />
        </header>
        <div ref={contentRef} id="workspace-content" tabIndex={-1} className={styles.content} data-page={visiblePath.split('/')[1]} aria-busy={loadingTab ? true : undefined}>
          {children}
        </div>
        {loadingTab && <div className={styles.tabLoading} role="status">
          <loadingTab.Icon size={26} strokeWidth={1.6} aria-hidden />
          正在加载{loadingTab.label}…
        </div>}
      </div>
      <WorkspaceSettings open={settingsOpen} initialTab={settingsTab} onClose={closeSettings} returnFocus={restoreSettingsFocus} preferences={preferences} setPreferences={setPreferences} storageError={storageError} />
      <WorkspaceAccountDialogs kind={accountDialog} user={user} onClose={() => { accountDialogKindRef.current = null; setAccountDialog(null); }} onSaved={updateAccount} returnFocus={accountDialogFocus} />
      <dialog ref={confirmRef} className={styles.confirm} aria-label="保存未完成的修改？" onCancel={event => { event.preventDefault(); if (!navigation.busy) navigation.cancel(); }}>
        <h2>保存未完成的修改？</h2><p>这条笔记还有未保存的内容。</p>{navigation.error && <p role="alert" className={styles.error}>{navigation.error}</p>}
        <div className={styles.confirmActions}><button type="button" className={styles.button} disabled={navigation.busy} onClick={navigation.cancel}>继续编辑</button><button type="button" className={styles.button} disabled={navigation.busy} onClick={navigation.discardAndContinue}>放弃修改</button><button type="button" className={`${styles.button} ${styles.primary}`} disabled={navigation.busy} onClick={() => void navigation.saveAndContinue()}>{navigation.busy ? '正在保存…' : '保存并继续'}</button></div>
      </dialog>
    </div>
  </WorkspaceContext.Provider>;
}
