'use client';

import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { FileText, Info, MessageCircle, X } from 'lucide-react';
import { authFetch } from '../utils/auth';
import styles from '../app/chat/chat.module.scss';

type Source = { noteId?: string; sessionId?: string; title: string; excerpt: string; noteDate: string };
type Evidence = { whyNow: string; sources: Source[] };

const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium' });

export default function ProactiveQuestionEvidence({ questionId }: { questionId: string }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogId = useId();
  const titleId = dialogId + '-title';
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    if (evidence || loading) return;
    setLoading(true);
    setError('');
    try {
      const response = await authFetch('/api/chat/proactive-question/' + encodeURIComponent(questionId) + '/evidence');
      if (response.status === 404) {
        setError('这个问题的依据已不可用。');
        return;
      }
      if (!response.ok) throw new Error('question_evidence_failed');
      const { data } = await response.json();
      if (typeof data?.whyNow !== 'string' || !Array.isArray(data.sources)) throw new Error('question_evidence_invalid');
      setEvidence(data);
    } catch {
      setError('暂时无法读取提问依据，请重试。');
    } finally { setLoading(false); }
  }

  const groups = new Map<string, Source[]>();
  for (const source of evidence?.sources ?? []) {
    if (!source.noteId && !source.sessionId) continue;
    const key = source.noteId ? 'note-' + source.noteId : 'chat-' + source.sessionId;
    const group = groups.get(key);
    if (group) group.push(source);
    else groups.set(key, [source]);
  }

  return <>
    <button type="button" ref={triggerRef} aria-haspopup="dialog" aria-controls={dialogId}
      onClick={() => { dialogRef.current?.showModal(); void load(); }}>
      <Info size={15} aria-hidden="true" />为什么问我
    </button>
    <dialog id={dialogId} className={styles.proactiveEvidence} ref={dialogRef} aria-labelledby={titleId}
      onClose={() => triggerRef.current?.focus({ preventScroll: true })}>
      <div className={styles.proactiveEvidenceHeader}>
        <h2 id={titleId}>为什么问我</h2>
        <button type="button" autoFocus aria-label="关闭提问依据" onClick={() => dialogRef.current?.close()}><X size={20} aria-hidden="true" /></button>
      </div>
      <div className={styles.proactiveEvidenceBody}>
        {loading && <p role="status">正在读取提问依据…</p>}
        {error && <div><p role="alert">{error}</p><button className={styles.proactiveEvidenceRetry} type="button" onClick={() => void load()}>重试</button></div>}
        {evidence && <>
          <p className={styles.proactiveEvidenceReason}>{evidence.whyNow}</p>
          {!!groups.size && <section aria-label="引用依据" className={styles.proactiveEvidenceSources}>
            <h3>引用依据</h3>
            <ul>{Array.from(groups, ([key, sources]) => {
              const { noteId, sessionId, title, noteDate } = sources[0];
              const date = new Date(noteDate);
              const href = noteId ? '/notes?highlight=' + encodeURIComponent(noteId) : '/chat?session=' + encodeURIComponent(sessionId || '');
              return <li key={key}>
                <div className={styles.proactiveEvidenceSourceHeader}>
                  {noteId ? <FileText size={16} aria-hidden="true" /> : <MessageCircle size={16} aria-hidden="true" />}
                  <Link href={href} data-proactive-source={noteId} prefetch={false}>{title || (noteId ? '无标题笔记' : '此前的回答')}</Link>
                  {!Number.isNaN(date.getTime()) && <time dateTime={noteDate}>{dateFormat.format(date)}</time>}
                </div>
                {Array.from(new Set(sources.map(source => source.excerpt))).map(excerpt => <blockquote key={excerpt}>{excerpt}</blockquote>)}
              </li>;
            })}</ul>
          </section>}
        </>}
      </div>
    </dialog>
  </>;
}
