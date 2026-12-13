'use client';

import React, { useState } from 'react';
import {
  ListChecks,
  Search,
  SquarePen,
  Trash2,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from 'lucide-react';
import { IChat } from '../types';
import { usePanelDismiss } from '../hooks/usePanelDismiss';
import {
  getChatHistoryLabel,
  matchesChatHistoryQuery,
} from '../utils/chatHistory';
import styles from './ChatHistoryPanel.module.scss';

interface ChatHistoryPanelProps {
  sessions: IChat[];
  currentSessionId: string;
  isClient: boolean;
  historyStatus?: 'loading' | 'error' | 'ready';
  embedded?: boolean;
  isOpen?: boolean;
  onClose?: () => void;
  onSessionSelect: (sessionId: string) => void;
  onNewSession: () => void;
  onDeleteSession: (e: React.MouseEvent, sessionId: string) => void;
  onDeleteSessions: (sessionIds: string[]) => void;
}

export default function ChatHistoryPanel({
  embedded = false,
  sessions,
  currentSessionId,
  isClient,
  historyStatus = 'ready',
  isOpen = false,
  onClose = () => {},
  onSessionSelect,
  onNewSession,
  onDeleteSession,
  onDeleteSessions,
}: ChatHistoryPanelProps) {
  const pendingHistory = !isClient || (!sessions.length && historyStatus !== 'ready');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const { panelRef, isModal } = usePanelDismiss(!embedded && isOpen, onClose, 767);
  const visibleSessions = sessions.filter((session) =>
    matchesChatHistoryQuery(session, query),
  );
  const selected = new Set(selectedIds);
  const selectedSessions = sessions.filter(session => selected.has(session.id));
  const allVisibleSelected = visibleSessions.length > 0 && visibleSessions.every(session => selected.has(session.id));
  const toggleVisible = () => {
    const next = new Set(selectedSessions.map(session => session.id));
    for (const { id } of visibleSessions) {
      if (allVisibleSelected) next.delete(id);
      else next.add(id);
    }
    setSelectedIds([...next]);
  };
  const newChat = () => {
    onNewSession();
    onClose();
  };

  if (!embedded && collapsed && !isOpen)
    return (
      <aside className={styles.rail} aria-label="聊天历史">
        <button
          type="button"
          className={styles.iconButton}
          aria-label="展开聊天侧栏"
          onClick={() => setCollapsed(false)}
        >
          <PanelLeftOpen size={18} />
        </button>
        <button
          type="button"
          className={styles.iconButton}
          aria-label="开启新对话"
          onClick={newChat}
        >
          <SquarePen size={18} />
        </button>
      </aside>
    );

  return (
    <>
      {!embedded && isOpen && (
        <div className={styles.backdrop} onClick={onClose} aria-hidden="true" />
      )}
      <aside
        ref={panelRef}
        tabIndex={-1}
        className={`${styles.sidebar} ${embedded ? styles.embedded : ''} ${isOpen ? styles.open : ''}`}
        aria-label="聊天历史"
        role={!embedded && isOpen && isModal ? 'dialog' : undefined}
        aria-modal={!embedded && isOpen && isModal ? true : undefined}
      >
        {!embedded && <div className={styles.toolbar}>
          <button type="button" className={styles.newChat} onClick={newChat}>
            <SquarePen size={18} />
            开启新对话
          </button>
          <button
            type="button"
            className={`${styles.iconButton} ${styles.desktopCollapse}`}
            aria-label="收起聊天侧栏"
            onClick={() => setCollapsed(true)}
          >
            <PanelLeftClose size={18} />
          </button>
          <button
            type="button"
            className={`${styles.iconButton} ${styles.mobileClose}`}
            aria-label="关闭聊天侧栏"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>}
        <label className={styles.search}>
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            placeholder="搜索已加载的对话"
            aria-label="搜索聊天"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className={styles.listHeading}>
          <h2>你的聊天</h2>
          <div className={styles.headingActions}>
            <span>{pendingHistory ? '—' : sessions.length}</span>
            {(batchMode || (isClient && sessions.length > 0)) && (
              <button
                type="button"
                className={styles.iconButton}
                aria-label={batchMode ? '退出多选' : '批量管理'}
                title={batchMode ? '退出多选' : '批量管理'}
                onClick={() => {
                  setBatchMode(!batchMode);
                  setSelectedIds([]);
                }}
              >
                {batchMode ? <X size={16} aria-hidden="true" /> : <ListChecks size={16} aria-hidden="true" />}
              </button>
            )}
          </div>
        </div>
        {batchMode && (
          <div className={styles.batchToolbar} role="group" aria-label="批量操作">
            <div className={styles.batchSelection}>
              <span role="status">已选 {selectedSessions.length} 项</span>
              <button type="button" className={styles.batchButton} disabled={!visibleSessions.length} onClick={toggleVisible}>
                {allVisibleSelected ? '取消全选' : '全选结果'}
              </button>
            </div>
            <button
              type="button"
              className={`${styles.batchButton} ${styles.batchDelete}`}
              disabled={!selectedSessions.length}
              onClick={() => {
                onClose();
                onDeleteSessions(selectedSessions.map(session => session.id));
              }}
            >
              <Trash2 size={14} aria-hidden="true" />
              删除所选
            </button>
          </div>
        )}
        <nav className={styles.list} aria-label="历史对话">
          {pendingHistory ? (
            <p className={styles.empty} data-workspace-loading="" role="status">{historyStatus === 'error' ? '对话历史加载失败' : '正在加载对话历史…'}</p>
          ) : visibleSessions.length === 0 ? (
            <div className={styles.empty}>
              <p>{query.trim() ? '没有找到这个话题' : '还没有聊天记录'}</p>
              <p>
                {query.trim()
                  ? '换个关键词试试。'
                  : '开启新对话，聊聊你的笔记或想法。'}
              </p>
            </div>
          ) : (
            visibleSessions.map((session) => {
              const label = getChatHistoryLabel(session);
              return (
                batchMode ? (
                  <label key={session.id} className={`${styles.session} ${styles.batchSession}`} title={label}>
                    <input
                      type="checkbox"
                      checked={selected.has(session.id)}
                      onChange={(event) => {
                        const next = selectedSessions.map(item => item.id);
                        setSelectedIds(event.target.checked ? [...next, session.id] : next.filter(id => id !== session.id));
                      }}
                    />
                    <span>{label}</span>
                  </label>
                ) : <div
                  key={session.id}
                  className={`${styles.session} ${session.id === currentSessionId ? styles.selected : ''}`}
                >
                  <button
                    type="button"
                    className={styles.selectSession}
                    aria-current={
                      session.id === currentSessionId ? 'page' : undefined
                    }
                    title={label}
                    onClick={() => {
                      onSessionSelect(session.id);
                      onClose();
                    }}
                  >
                    {label}
                  </button>
                  <button
                    type="button"
                    className={styles.deleteButton}
                    aria-label={`删除对话：${label}`}
                    title={`删除对话：${label}`}
                    onClick={(event) => {
                      onClose();
                      onDeleteSession(event, session.id);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })
          )}
        </nav>
      </aside>
    </>
  );
}
