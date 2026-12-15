/*
Input: 真实卡片列表、只读搜索/月历、highlight 来源、对话与主动提问来源标记、新建意图与持久工作区
Output: 列表、旧笔记导入、笔记发现、阅读、侧栏讨论与编辑流程；保留来源返回与未保存保护
Pos: notes 页面入口；修改时同步 ./README.md
*/
'use client';

import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import dynamicComponent from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, FileUp, PencilLine, Plus, Search, X } from 'lucide-react';
import { getUser, isAuthenticated } from '../../utils/auth';
import { readChatSourceReturn, type ChatSourceReturn } from '../../utils/chatSourceReturn';
import WorkspaceBackButton from '../../components/workspace/WorkspaceBackButton';
import { useWorkspace } from '../../components/workspace/WorkspaceContext';
import { useAuthGuard } from './hooks/useAuthGuard';
import { NoteWriteConflict, useNotes } from './hooks/useNotes';
import type { CreateNoteCommand, Note } from './hooks/useNotes';
import { useFocusedSourceNote } from './hooks/useFocusedSourceNote';
import styles from './NotesWorkspace.module.scss';
import NoteDiscoveryPanel from '../../components/NoteDiscoveryPanel';
import NotesFeed from './components/NotesFeed';
import { useNoteSearch } from './hooks/useNoteSearch';

const NoteWorkspaceReader = dynamicComponent(() => import('./components/NoteWorkspaceReader'), { ssr: false, loading: () => <p role="status">正在加载阅读视图…</p> });
const NoteWorkspaceEditor = dynamicComponent(() => import('./components/NoteWorkspaceEditor'), { ssr: false, loading: () => <p role="status">正在加载编辑器…</p> });
const RelatedNotesDrawer = dynamicComponent(() => import('./components/RelatedNotesDrawer'), { ssr: false });
const NoteDiscussionPanel = dynamicComponent(() => import('./components/NoteDiscussionPanel'), {
  ssr: false, loading: () => <p role="status" className={styles.discussionLoading}>正在打开笔记讨论…</p>,
});

export const dynamic = 'force-dynamic';

function NotesContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const workspace = useWorkspace();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [relatedId, setRelatedId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [discussion, setDiscussion] = useState<{ owner: object; open: boolean } | null>(null);
  const [chatReturn, setChatReturn] = useState<ChatSourceReturn | null>(null);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const deleteRef = useRef<HTMLDivElement>(null);
  const deleteReturnFocus = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inlineSearch = useRef<HTMLDivElement>(null);
  const inlineSearchInput = useRef<HTMLInputElement>(null);
  const topSearchTrigger = useRef<HTMLButtonElement>(null);
  const topSearchInput = useRef<HTMLInputElement>(null);
  const focusTopSearch = useCallback((input: HTMLInputElement | null) => {
    topSearchInput.current = input;
    input?.focus({preventScroll: true});
  }, []);
  const [searchScrolledPast, setSearchScrolledPast] = useState(false);
  const [topSearchOpen, setTopSearchOpen] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const createdNote = useRef<Note | null>(null);
  const user = useAuthGuard({ isAuthenticated, getUser, routerPush: router.push, redirectTo: '/auth' });
  const { notes, isLoading, isFetching, isSuccess, deleteNote, createNote, updateNote, refreshRecommendCache, meltFrost, refetchNotes,
    loadMoreNotes, hasMoreNotes, isLoadingMore, loadMoreError } = useNotes(user, { onError: setError });
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [composingSearch, setComposingSearch] = useState(false);
  const [readVersion, setReadVersion] = useState(0);
  const scrollPositions = useRef(new Map<string, number>());
  const lastOpened = useRef<string | null>(null);
  const lastOpenedIndex = useRef(0);
  const search = useNoteSearch(user?.id ?? null, query, readVersion + (workspace?.noteImportVersion ?? 0));
  const emptyLibrary = !!user?.id && isSuccess && !isLoading && !isFetching && !error
    && !query && !searchInput && !notes.length && !hasMoreNotes;
  const waitingForLibrary = !query && !notes.length && !error && (isLoading || isFetching || !user?.id);
  const { applyFrostLayers } = search;
  const clearFrost = useCallback(async (id: string) => {
    const layers = await meltFrost(id);
    if (layers != null) applyFrostLayers(id, layers);
    return layers;
  }, [meltFrost, applyFrostLayers]);
  const listNotes = query ? search.notes : notes;
  useEffect(() => {
    if (composingSearch) return;
    if (!searchInput.trim()) { setQuery(''); return; }
    const timer = window.setTimeout(() => setQuery(searchInput.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchInput, composingSearch]);
  const highlightId = searchParams.get('highlight') || '';
  const fromChat = searchParams.get('fromChat') || '';
  const fromQuestion = searchParams.get('fromQuestion') || '';
  useEffect(() => {
    setChatReturn(user?.id && (fromChat || fromQuestion) ? readChatSourceReturn(user.id) : null);
  }, [user?.id, fromChat, fromQuestion, highlightId]);
  const sameAccount = chatReturn?.userId === user?.id;
  const sessionReturn = sameAccount && fromChat && !fromQuestion && chatReturn?.kind !== 'question'
    && chatReturn?.sessionId === fromChat ? chatReturn : null;
  const questionReturn = sameAccount && fromQuestion && !fromChat && chatReturn?.kind === 'question' && chatReturn.questionId === fromQuestion
    && chatReturn.noteId === highlightId ? chatReturn : null;
  const returnContext = sessionReturn ?? questionReturn;
  const chatReturnHref = questionReturn ? '/chat?question=' + encodeURIComponent(questionReturn.questionId)
    : sessionReturn ? '/chat?session=' + encodeURIComponent(sessionReturn.sessionId) : null;
  const chatReturnLabel = questionReturn ? '返回当前提问' : '返回刚才的对话';
  const chatReturnTitle = questionReturn ? 'AI 主动提问' : sessionReturn?.sessionTitle?.trim() || '刚才的对话';
  const composeIntent = searchParams.get('compose') === '1';
  // The URL owns this view so ordinary workspace navigation and history traversal
  // can leave it without relying on an unrelated highlight change.
  const compose = composeIntent && !highlightId && Boolean(user?.id);
  const focused = useFocusedSourceNote(user?.id ?? null, highlightId, notes.some((note) => note._id === highlightId));
  const focusedNote = focused.state?.status === 'ready' ? focused.state.note : undefined;
  const { captureMutation, applyCanonical, applyRecommendCache } = focused;
  const currentNote = notes.find((note) => note._id === highlightId) ?? focusedNote;
  const detail = Boolean(highlightId) || compose;
  const edit = Boolean(currentNote && editing === user?.id + ':' + currentNote._id);
  const editorActive = compose || edit;
  const setNoteEditorActive = workspace?.setNoteEditorActive;
  useEffect(() => {
    if (!editorActive || !setNoteEditorActive) return;
    setNoteEditorActive(true);
    return () => setNoteEditorActive(false);
  }, [editorActive, setNoteEditorActive]);
  const topbar = workspace?.topbarActions;
  useEffect(() => {
    const root = listRef.current;
    const searchBox = inlineSearch.current;
    if (emptyLibrary || waitingForLibrary) {
      setSearchScrolledPast(false);
      setTopSearchOpen(false);
      return;
    }
    if (!topbar || detail || !root || !searchBox || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.rootBounds && root.clientHeight > 0) {
        setSearchScrolledPast(entry.boundingClientRect.bottom <= entry.rootBounds.top);
      }
    }, {root});
    observer.observe(searchBox);
    return () => observer.disconnect();
  }, [detail, topbar, user?.id, emptyLibrary, waitingForLibrary]);
  useEffect(() => {
    if (detail) setTopSearchOpen(false);
  }, [detail]);
  const detailOwner = useRef({ userId: user?.id, noteId: highlightId });
  if (detailOwner.current.userId !== user?.id || detailOwner.current.noteId !== highlightId) {
    detailOwner.current = { userId: user?.id, noteId: highlightId };
  }
  const hasDiscussion = discussion?.owner === detailOwner.current;
  const discussionOpen = hasDiscussion && discussion.open && !editorActive && !relatedId;
  const closeDiscussion = () => setDiscussion(current => current && { ...current, open: false });
  const requestAction = workspace?.requestAction;
  const actSafely = useCallback((action: () => void) => { if (requestAction) requestAction(action); else action(); }, [requestAction]);
  const go = useCallback((href: string) => {
    actSafely(() => { setEditing(null); setRelatedId(null); router.push(href, { scroll: false }); });
  }, [actSafely, router]);
  const openNote = useCallback((id: string) => {
    lastOpened.current = id;
    const cards = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-note-id]') ?? []);
    lastOpenedIndex.current = Math.max(0, cards.findIndex(card => card.dataset.noteId === id));
    listScroll.current = listRef.current?.scrollTop ?? listScroll.current;
    const origin = sessionReturn ? '&fromChat=' + encodeURIComponent(sessionReturn.sessionId) : '';
    go('/notes?highlight=' + encodeURIComponent(id) + origin);
  }, [go, sessionReturn]);
  const discuss = () => {
    const owner = detailOwner.current;
    actSafely(() => {
      if (!active.current || detailOwner.current !== owner || !owner.userId) return;
      setRelatedId(null);
      setDiscussion({ owner, open: true });
    });
  };
  useEffect(() => {
    if (!compose) return;
    setEditing(null); setRelatedId(null); createdNote.current = null;
  }, [compose]);
  useEffect(() => {
    setEditing(null); setRelatedId(null);
    if (detailRef.current) detailRef.current.scrollTop = 0;
  }, [highlightId]);
  const previousDetail = useRef(detail);
  const restoreCardFocus = useRef(false);
  useEffect(() => {
    if (previousDetail.current && !detail) restoreCardFocus.current = true;
    previousDetail.current = detail;
    if (!detail && !search.isLoading && listRef.current) {
      const top = scrollPositions.current.get(query) ?? 0;
      listScroll.current = top;
      listRef.current.scrollTop = top;
      if (restoreCardFocus.current && lastOpened.current) {
        const cards = Array.from(listRef.current.querySelectorAll<HTMLButtonElement>('[data-note-id]'));
        const target = cards.find(card => card.dataset.noteId === lastOpened.current) ?? cards[Math.min(lastOpenedIndex.current, cards.length - 1)];
        target?.focus({ preventScroll: true });
        if (target) restoreCardFocus.current = false;
      }
    }
  }, [detail, query, listNotes.length, search.isLoading]);
  const lastUser = useRef(user?.id);
  useEffect(() => {
    if (lastUser.current === user?.id) return;
    const previousUser = lastUser.current;
    lastUser.current = user?.id;
    if (previousUser) { setEditing(null); setRelatedId(null); createdNote.current = null; setSearchInput(''); setQuery(''); scrollPositions.current.clear(); lastOpened.current = null; }
  }, [user?.id]);

  const updateFocusedNote = useCallback(async (...args: Parameters<typeof updateNote>) => {
    const ownership = captureMutation(args[0].noteId);
    try {
      const canonical = await updateNote(...args); applyCanonical(canonical, ownership); setReadVersion(value => value + 1); return canonical;
    } catch (cause) {
      if (cause instanceof NoteWriteConflict) { applyCanonical(cause.current, ownership); setReadVersion(value => value + 1); }
      throw cause;
    }
  }, [updateNote, captureMutation, applyCanonical]);
  const refreshSourceRecommendCache = useCallback(async (id: string) => {
    if (focusedNote?._id !== id) { await refreshRecommendCache(id); return; }
    const ownership = captureMutation(id);
    if (!ownership) throw new Error('原笔记已不可用');
    const cache = await refreshRecommendCache(id, focusedNote);
    applyRecommendCache(focusedNote.revision, cache, ownership);
  }, [focusedNote, captureMutation, applyRecommendCache, refreshRecommendCache]);
  const create = useCallback(async (command: CreateNoteCommand) => {
    const note = await createNote(command); createdNote.current = note; setReadVersion(value => value + 1); workspace?.refreshNotesCalendar?.(); return note;
  }, [createNote, workspace]);

  useEffect(() => {
    if (!pendingDelete) return;
    const previous = deleteReturnFocus.current ?? document.activeElement as HTMLElement | null;
    deleteRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => {
      deleteReturnFocus.current = null;
      if (previous?.isConnected) previous.focus();
    };
  }, [pendingDelete]);

  const clearSearch = () => { setSearchInput(''); setQuery(''); };
  const renderSearchBox = (compact = false) => (
    <div className={`${styles.searchBox}${compact ? ' ' + styles.topSearchBox : ''}`}
      ref={compact ? undefined : inlineSearch}
      style={!compact && topSearchOpen ? {visibility: 'hidden'} : undefined}>
      <Search size={16} aria-hidden="true" />
      <input type="search" ref={compact ? focusTopSearch : inlineSearchInput}
        aria-label="搜索笔记" placeholder="找找曾经写下的想法" value={searchInput} maxLength={100}
        onCompositionStart={() => setComposingSearch(true)} onCompositionEnd={() => setComposingSearch(false)}
        onChange={event => setSearchInput(event.target.value)} />
      {searchInput && <button type="button" aria-label="清除搜索" className={styles.iconButton}
        onClick={() => { (compact ? topSearchInput : inlineSearchInput).current?.focus({preventScroll: true}); clearSearch(); }}>
        <X size={15} aria-hidden="true" />
      </button>}
    </div>
  );
  const renderTopSearch = () => (
    <div className={styles.topSearch}
      onBlur={event => {
        if (topSearchOpen && !event.currentTarget.contains(event.relatedTarget)) setTopSearchOpen(false);
      }}
      onKeyDown={event => {
        if (!topSearchOpen || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        setTopSearchOpen(false);
        requestAnimationFrame(() => (topSearchTrigger.current ?? inlineSearchInput.current)?.focus({preventScroll: true}));
      }}>
      {topSearchOpen ? renderSearchBox(true) : <button type="button" ref={topSearchTrigger} className={styles.button}
        aria-label="搜索笔记" title={searchInput || '搜索笔记'} onClick={() => setTopSearchOpen(true)}>
        <Search size={16} aria-hidden="true" /><span className={styles.topSearchLabel}>{searchInput || '搜索笔记'}</span>
      </button>}
    </div>
  );
  const backToList = <button type="button" className={editorActive ? styles.editorBack : topbar ? styles.button : styles.backButton} onClick={() => go('/notes')}
    aria-label="返回笔记" title={editorActive ? undefined : '返回笔记'}>
    <ArrowLeft size={15} aria-hidden="true" />
    <span className={styles.detailActionLabel}>{editorActive ? '返回' : '返回笔记'}</span>
  </button>;
  const backToChat = chatReturnHref && <button type="button" className={styles.primaryButton}
    title={chatReturnTitle} onClick={() => go(chatReturnHref)}>
    <ArrowLeft size={15} aria-hidden="true" />{chatReturnLabel}
  </button>;

  const renderDiscoveryLayout = (entry?: ReactNode, reader?: ReactNode) => <>
      <div ref={listRef} data-testid="notes-list-scroll" className={styles.scroll} hidden={detail || Boolean(reader)}
        onScroll={(event) => { if (!detail && !search.isLoading) { listScroll.current = event.currentTarget.scrollTop; scrollPositions.current.set(query, listScroll.current); } }}>
        {waitingForLibrary ? <p role="status" className={styles.empty}>正在加载笔记…</p> :
          emptyLibrary ? <section className={styles.firstNote} aria-labelledby="first-note-heading">
            <div className={styles.paper} aria-hidden="true"><PencilLine size={25} strokeWidth={1.65} /></div>
            <h1 id="first-note-heading">从一个想法开始</h1>
            <p>记下今天的想法，或带来几篇旧笔记，和 AI 接着聊。</p>
            <div className={styles.firstActions}>
              <button type="button" className={styles.primaryButton} onClick={() => go('/notes?compose=1')}>
                <Plus size={17} aria-hidden="true" />写第一篇笔记
              </button>
              <button type="button" className={styles.button} aria-haspopup="dialog" onClick={workspace?.openNoteImport}>
                <FileUp size={17} aria-hidden="true" />导入旧笔记
              </button>
            </div>
            <small>可以直接粘贴文字，或选择 TXT、Markdown 文件。</small>
          </section> :
        <div className={styles.listPage} data-notes-list-page>
          <header className={styles.pageHeader}>
            <p className={styles.date}>{new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date())}</p>
            <h1>笔记</h1><p>写下此刻。之后可以把它交给 AI，继续想下去。</p>
          </header>
          <button type="button" className={styles.quickCapture} onClick={() => go('/notes?compose=1')} aria-label="打开快速记录">
            <span className={styles.captureIcon}><PencilLine size={16} /></span><span>记下一个想法…</span><Plus size={17} />
          </button>
          <div className={styles.discoverySlot}>{entry}</div>
          <div className={styles.listTools}>
            <h2>{query ? '搜索结果' : '最近记录'} <span>已加载 {listNotes.length} 条</span></h2>
            {renderSearchBox()}
          </div>
          <div className={styles.feedLayout}>
            <div className={styles.feedMain} aria-busy={query ? search.isLoading : isLoading}>
              {(query ? search.error : error) && <div className={styles.error} role="alert">{query ? search.error : error} <button type="button" className={styles.button} onClick={() => { if (query) void search.retry(); else { setError(''); void refetchNotes(); } }}>重试</button></div>}
              {query && search.isLoading ? <p className={styles.empty} role="status">正在搜索笔记…</p>
                : query && !listNotes.length && !search.error ? <div className={styles.empty}>
                  <h3>没有找到相关笔记</h3>
                  <button type="button" className={styles.button} onClick={clearSearch}>清除搜索条件</button>
                </div> : <NotesFeed notes={listNotes} onOpen={openNote} onMelt={clearFrost} />}
              {!!listNotes.length && <footer className={styles.listFooter}>
                {(query ? search.loadMoreError : loadMoreError) && <p role="alert" className={styles.error}>{query ? search.loadMoreError : loadMoreError}</p>}
                {(query ? search.hasMore || search.loadMoreError : hasMoreNotes || loadMoreError) && <button type="button" className={styles.button} disabled={query ? search.isLoadingMore : isLoadingMore} onClick={() => { if (query) void search.loadMore(); else void loadMoreNotes(); }}>{(query ? search.isLoadingMore : isLoadingMore) ? '正在加载…' : (query ? search.loadMoreError : loadMoreError) ? '重试加载更早的笔记' : '加载更早的笔记'}</button>}
                {!(query ? search.hasMore || search.loadMoreError : hasMoreNotes || loadMoreError) && <span>{query ? '已显示全部搜索结果' : '已经看到最早的记录'}</span>}
              </footer>}
            </div>
          </div>
        </div>}
      </div>
      {!detail && reader}
      {!detail && !reader && !emptyLibrary && !waitingForLibrary && topbar && (searchScrolledPast || topSearchOpen) && createPortal(renderTopSearch(), topbar)}
    </>;

  return (
    <main className={styles.workspace + (relatedId && !editorActive ? ' ' + styles.withRelated : '')}>
      {editorActive && <div className={styles.editorScrim} aria-hidden="true" />}
      {user?.id ? <NoteDiscoveryPanel key={user.id} userId={user.id} enabled={!detail} renderLayout={renderDiscoveryLayout}
        onSession={session => go('/chat?session=' + encodeURIComponent(session.id))} /> : renderDiscoveryLayout()}
      {detail && <section className={styles.detail} aria-label="笔记详情">
        {!editorActive && workspace?.topbarBack && <WorkspaceBackButton
          label={returnContext ? chatReturnLabel : '返回笔记'}
          title={returnContext ? chatReturnTitle : undefined}
          onClick={() => go(chatReturnHref ?? '/notes')} />}
        {!editorActive && topbar && returnContext && createPortal(<nav className={styles.detailNav} aria-label="笔记导航">
          {backToList}
        </nav>, topbar)}
        {!workspace?.topbarBack && highlightId && returnContext && !editorActive && <nav className={styles.chatReturn} aria-label="返回原对话">
          <div className={styles.chatReturnInner}>
            {backToChat}
            <div className={styles.chatReturnCopy}>
              <strong title={chatReturnTitle}>{chatReturnTitle}</strong>
              <span>回到刚才的位置，继续未发送的内容</span>
            </div>
          </div>
        </nav>}
        <div className={editorActive ? `${styles.scroll} ${styles.editorScroll}` : styles.scroll} ref={detailRef}>
        {editorActive && <nav className={styles.editorNav} aria-label="笔记导航">
          {backToList}
          {backToChat}
        </nav>}
        <div className={editorActive ? styles.editorPage : styles.page}>
          {!editorActive && (!workspace?.topbarBack || (returnContext && !topbar)) && backToList}
          {compose ? <NoteWorkspaceEditor key={'compose:' + (user?.id ?? '')} mode="compose" userId={user?.id ?? null} createNote={create} scrollRef={detailRef}
            onKeepDraft={() => router.push('/notes', { scroll: false })}
            onCancel={() => router.push('/notes', { scroll: false })}
            onSaved={() => { const id = createdNote.current?._id; router.push(id ? '/notes?highlight=' + encodeURIComponent(id) : '/notes', { scroll: false }); }} />
            : currentNote ? edit ?
              <NoteWorkspaceEditor key={'edit:' + user?.id + ':' + currentNote._id} mode="edit" note={currentNote} userId={user?.id ?? null} updateNote={updateFocusedNote} scrollRef={detailRef}
                onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); setError(''); }} />
              : <NoteWorkspaceReader key={currentNote._id} note={currentNote} relatedOpen={relatedId === currentNote._id}
                onDiscuss={discuss} discussionOpen={discussionOpen}
                onEdit={() => actSafely(() => { closeDiscussion(); setEditing(user?.id + ':' + currentNote._id); })}
                onRelated={() => { closeDiscussion(); setRelatedId(id => id === currentNote._id ? null : currentNote._id); }}
                onDelete={(trigger) => actSafely(() => {
                  deleteReturnFocus.current = trigger ?? document.activeElement as HTMLElement | null;
                  setDeleteError(''); setPendingDelete(currentNote._id);
                })} />
            : focused.state?.status === 'missing' ? <p role="status" className={styles.empty}>原笔记已删除或当前账号无权查看。</p>
              : focused.state?.status === 'error' ? <div className={styles.error} role="alert">原笔记读取失败。<button type="button" className={styles.button} onClick={focused.retry}>重试</button></div>
                : <p role="status" className={styles.empty}>正在读取原笔记…</p>}
        </div>
        </div>
      </section>}
      {hasDiscussion && user?.id && currentNote && <NoteDiscussionPanel key={user.id + ':' + currentNote._id}
        userId={user.id} noteId={currentNote._id} noteTitle={currentNote.title?.trim() || '无标题笔记'}
        open={discussionOpen} onClose={closeDiscussion} onOpenChat={id => go('/chat?session=' + encodeURIComponent(id))} />}
      {relatedId && !editorActive && <RelatedNotesDrawer isOpen selectedNoteId={relatedId} onClose={() => setRelatedId(null)}
        allNotes={focusedNote ? [...notes, focusedNote] : notes} onRefreshRecommendCache={refreshSourceRecommendCache} onOpenNote={openNote} />}
      {pendingDelete && <div className={styles.modalBackdrop} onClick={() => { if (!deleting) setPendingDelete(null); }}>
        <div role="dialog" aria-modal="true" aria-labelledby="note-delete-title" className={styles.modal} ref={deleteRef} onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!deleting) setPendingDelete(null); }
            if (event.key === 'Tab') {
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
              const first = buttons[0], last = buttons[buttons.length - 1];
              if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
              else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
            }
          }}>
          <h2 id="note-delete-title">删除笔记</h2><p>确定要删除这条笔记吗？此操作无法撤销。</p>
          {deleteError && <p className={styles.error} role="alert">{deleteError}</p>}
          <div className={styles.modalActions}>
            <button type="button" className={styles.button} disabled={deleting} onClick={() => setPendingDelete(null)}>取消</button>
            <button type="button" className={styles.dangerButton} disabled={deleting} onClick={async () => {
              if (deleting) return;
              const id = pendingDelete; setDeleting(true); setDeleteError('');
              const owner = detailOwner.current;
              const isCurrent = () => active.current && detailOwner.current === owner && owner.noteId === id;
              try {
                await deleteNote(id);
                setReadVersion(value => value + 1); workspace?.refreshNotesCalendar?.();
                if (!isCurrent()) return;
                focused.markUnavailable(id); setPendingDelete(null); go('/notes');
              } catch (cause) {
                if (isCurrent()) setDeleteError(cause instanceof Error ? cause.message : '删除失败，请重试。');
              } finally {
                if (active.current) {
                  setDeleting(false);
                  if (detailOwner.current !== owner) setPendingDelete(null);
                }
              }
            }}>{deleting ? '删除中…' : '删除'}</button>
          </div>
        </div>
      </div>}
    </main>
  );
}

export default function NotesPage() {
  return <Suspense fallback={<p role="status">正在加载笔记…</p>}><NotesContent /></Suspense>;
}
