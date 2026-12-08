/*
Input: 当前账号、选中的笔记和讨论栏开关
Output: 在笔记旁完成单笔记讨论，按服务端确认恢复会话并打开 AI 对话历史
Pos: notes/components；修改时同步 ../README.md
*/
'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight, X } from 'lucide-react';
import ChatInputArea from '../../../components/ChatInputArea';
import ChatMainContent from '../../../components/ChatMainContent';
import { createLocalSessionId, fetchChatSessionsRemote } from '../../../hooks/chatSessionStore';
import { noteTurnStorageKey, useChatStream } from '../../../hooks/useChatStream';
import { usePanelDismiss } from '../../../hooks/usePanelDismiss';
import type { IChat, IMessage } from '../../../types';
import styles from './NoteDiscussionPanel.module.scss';

type Draft = { input: string; sessionId: string };

function readStored<T>(key: string): Partial<T> {
  try { return JSON.parse(sessionStorage.getItem(key) || '{}') ?? {}; }
  catch { return {}; }
}

type Props = {
  userId: string;
  noteId: string;
  noteTitle: string;
  open: boolean;
  onClose: () => void;
  onOpenChat: (sessionId: string) => void;
};

export default function NoteDiscussionPanel({ userId, noteId, noteTitle, open, onClose, onOpenChat }: Props) {
  const { panelRef, isModal } = usePanelDismiss<HTMLElement>(open, onClose, 1199);
  const draftKey = `note_discussion_draft_${userId}_${noteId}`;
  const [initialTitle] = useState(noteTitle);
  const [input, setInput] = useState(() => readStored<Draft>(draftKey).input ?? '');
  const [sessions, setSessions] = useState<IChat[]>([]);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const { loading, error, sendMessage } = useChatStream(undefined, userId, false);
  const session = sessions[0];
  const committedId = session && !session.id.startsWith('local_') ? session.id : undefined;

  useEffect(() => {
    let active = true;
    void fetchChatSessionsRemote().then(history => {
      if (!active) return;
      const eligible = history.filter(chat => chat.sourceNoteId === noteId && chat.messages[0]?.role === 'user');
      const draft = readStored<Draft>(draftKey);
      const turnKey = draft.sessionId ? noteTurnStorageKey(userId, draft.sessionId) : undefined;
      const pending = turnKey ? readStored<{ id: string; input: string }>(turnKey) : {};
      const recovered = pending.id && eligible.find(chat => chat.messages.some(message => message.noteTurnRequestId === pending.id));
      const resumed = recovered || eligible.find(chat => chat.id === draft.sessionId)
        || (pending.id && draft.sessionId?.startsWith('local_') ? undefined : eligible[0]);
      if (recovered) {
        try {
          if (turnKey) sessionStorage.removeItem(turnKey);
          if (draft.input?.trim() === pending.input) {
            setInput('');
            sessionStorage.removeItem(draftKey);
          }
        } catch {}
      }
      setSessions([resumed || {
        id: draft.sessionId?.startsWith('local_') ? draft.sessionId : createLocalSessionId(),
        title: initialTitle, sourceNoteId: noteId, messages: [],
      }]);
      setHistoryState('ready');
    }).catch(() => { if (active) setHistoryState('error'); });
    return () => { active = false; };
  }, [draftKey, historyAttempt, initialTitle, noteId, userId]);

  function updateDraft(value: string, sessionId: string) {
    setInput(value);
    try {
      if (value) sessionStorage.setItem(draftKey, JSON.stringify({ input: value, sessionId } satisfies Draft));
      else sessionStorage.removeItem(draftKey);
    } catch {}
  }

  function updateMessages(id: string, messages: IMessage[]) {
    setSessions(current => current.map(chat => chat.id === id ? { ...chat, messages } : chat));
  }

  async function send() {
    if (!session || loading || !input.trim()) return;
    // Retain the draft until the server commits. A disconnect can be retried with the same request.
    const messages = session.messages.at(-1)?.role === 'user' ? session.messages.slice(0, -1) : session.messages;
    if (await sendMessage(input.trim(), { ...session, messages }, userId, updateMessages, setSessions)) {
      updateDraft('', session.id);
    }
  }

  if (!open) return null;
  return (
    <div className={styles.slot}>
      {isModal && <div className={styles.backdrop} aria-hidden="true" onClick={onClose} />}
      <aside ref={panelRef} className={styles.panel} tabIndex={-1} aria-label="笔记讨论"
        role={isModal ? 'dialog' : 'complementary'} aria-modal={isModal || undefined}>
        <header className={styles.header}>
          <h2>笔记讨论</h2>
          {committedId && <button type="button" onClick={() => onOpenChat(committedId)} disabled={loading}>
            在 AI 对话中打开<ArrowUpRight size={14} aria-hidden="true" />
          </button>}
          <button type="button" className={styles.close} onClick={onClose} aria-label="关闭笔记讨论" title="关闭笔记讨论">
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        {historyState === 'loading' ? <p className={styles.notice} role="status">正在加载讨论…</p>
          : historyState === 'error' ? (
            <div className={styles.notice} role="alert">
              <p>讨论记录加载失败。</p>
              <button type="button" onClick={() => { setHistoryState('loading'); setHistoryAttempt(attempt => attempt + 1); }}>重试</button>
            </div>
          ) : session && <>
            {session.messages.length
              ? <ChatMainContent embedded messages={session.messages} sourceNoteId={noteId} isLoading={loading} />
              : <div className={styles.empty}>围绕这篇笔记提问</div>}
            <ChatInputArea input={input} loading={loading} error={error} onSend={() => void send()}
              placeholder="想和 AI 讨论什么？" onInputChange={value => updateDraft(value, session.id)} />
          </>}
      </aside>
    </div>
  );
}
