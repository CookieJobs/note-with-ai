'use client';

import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, Ellipsis, FileText, Info, MessageCircle } from 'lucide-react';
import { authFetch } from '../utils/auth';
import styles from '../app/chat/chat.module.scss';

export interface ProactiveQuestion {
  id: string;
  text: string;
  lead?: string;
  expiresAt: string;
  sourceNotes?: { noteId: string; title: string; noteDate: string }[];
}

export default function ProactiveQuestionCard({ question, answering, onAnswer, onCancel, onDismiss }: {
  question: ProactiveQuestion;
  answering: boolean;
  onAnswer: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const [sources, setSources] = useState<{ noteId?: string; sessionId?: string; title: string; excerpt: string; noteDate: string }[]>([]);
  const [why, setWhy] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const infoDialog = useRef<HTMLDialogElement>(null);
  const infoTitleId = useId();
  const contentId = useId();
  const feedbackIds = useRef(new Map<string, string>());
  const endpoint = '/api/chat/proactive-question/' + question.id;
  async function request(path: string, options?: RequestInit) {
    setPending(true);
    setError('');
    try {
      const response = await authFetch(endpoint + path, options);
      if (response.status === 404) { onDismiss(); return; }
      if (!response.ok) throw new Error('proactive_question_request_failed');
      const { data } = await response.json();
      if (path === '/evidence') { setSources(data.sources); setWhy(data.whyNow); }
      else onDismiss();
    } catch { setError('暂时无法完成，请重试。'); }
    finally { setPending(false); }
  }
  function sendFeedback(action: 'incorrect' | 'resolved') {
    const requestId = feedbackIds.current.get(action) ?? crypto.randomUUID();
    feedbackIds.current.set(action, requestId);
    void request('/feedback', { method: 'POST', body: JSON.stringify({ action, requestId }) });
  }
  return <section className={styles.proactiveQuestion} aria-label="有个问题想问你">
    <div className={styles.proactiveHeader}>
      <div className={styles.proactiveLabel}>
        <span className={styles.proactiveMark}><MessageCircle size={16} aria-hidden="true" /></span>
        有个问题想问你
      </div>
      <div className={styles.proactiveHeaderActions}>
        <button type="button" className={styles.proactiveInfoButton} aria-haspopup="dialog"
          onClick={() => infoDialog.current?.showModal()}>
          <Info size={15} aria-hidden="true" />功能说明
        </button>
        {!answering && <button type="button" className={styles.proactiveInfoButton}
          aria-controls={contentId} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
          {collapsed ? '继续查看' : '暂时略过'}
        </button>}
      </div>
    </div>
    <dialog ref={infoDialog} className={styles.proactiveInfoDialog} aria-labelledby={infoTitleId}>
      <header>
        <h2 id={infoTitleId}>关于主动提问</h2>
        <p>AI 把你隔了一段时间写下的笔记放在一起，帮你重新看见一个值得想一想的选择。</p>
      </header>
      <ol className={styles.proactiveInfoSteps}>
        <li>
          <div className={styles.proactiveInfoArt} aria-hidden="true" />
          <div className={styles.proactiveInfoStepText}>
            <h3><span aria-hidden="true">1</span>找出相关笔记</h3>
            <p>比如，你以前写过想做管理，最近又写到带新人很有成就感。AI 在后台找到了这两条记录。</p>
          </div>
        </li>
        <li>
          <div className={styles.proactiveInfoArt} aria-hidden="true" />
          <div className={styles.proactiveInfoStepText}>
            <h3><span aria-hidden="true">2</span>核对原文和后续</h3>
            <p>AI 回看两篇笔记里的具体表述，也会核对后来的相关记录和你之前对主动提问的回答。</p>
          </div>
        </li>
        <li>
          <div className={styles.proactiveInfoArt} aria-hidden="true" />
          <div className={styles.proactiveInfoStepText}>
            <h3><span aria-hidden="true">3</span>在新对话里问你</h3>
            <p>有足够依据时，AI 会准备一道问题。比如「如果继续做专业工作也能带新人，你还想做管理吗？」</p>
          </div>
        </li>
      </ol>
      <p className={styles.proactiveInfoNote}>你可以点「来自笔记」回看原文，或点「为什么问我」看依据。想聊就回答，也可以略过。</p>
      <footer><button type="button" onClick={() => infoDialog.current?.close()}>知道了</button></footer>
    </dialog>
    <div id={contentId} className={styles.proactiveContent} hidden={collapsed}>
      {question.lead && <p className={styles.proactiveLead}>{question.lead}</p>}
      <h2 className={styles.proactivePrompt}>{question.text}</h2>
      {!!question.sourceNotes?.length && <div className={styles.proactiveSources} aria-label="原笔记">
        <span>来自笔记</span>
        <ul>{question.sourceNotes.map(note => <li key={note.noteId}>
          <Link className={styles.proactiveSourceLink} data-proactive-source={note.noteId}
            href={'/notes?highlight=' + encodeURIComponent(note.noteId)} prefetch={false}>
            <FileText size={15} aria-hidden="true" />
            <span>{note.title || '无标题笔记'}</span>
            {!note.title && <time dateTime={note.noteDate}>{new Date(note.noteDate).toLocaleDateString('zh-CN')}</time>}
            <ChevronRight className={styles.proactiveSourceArrow} size={15} aria-hidden="true" />
          </Link>
        </li>)}</ul>
      </div>}
      <div className={styles.proactiveFooter}>
        <div className={styles.proactiveActions}>
          {answering ? <><span role="status">正在回答这个问题</span><button type="button" onClick={onCancel}>取消</button></>
            : <button type="button" className={styles.proactivePrimary} onClick={onAnswer}>回答这个问题</button>}
          <button type="button" aria-expanded={!!why} disabled={pending} onClick={() => why ? setWhy('') : void request('/evidence')}>
            为什么问我 <ChevronDown size={14} aria-hidden="true" />
          </button>
        </div>
        {!answering && <details className={styles.proactiveMore}>
          <summary><Ellipsis size={16} aria-hidden="true" />更多操作</summary>
          <div className={styles.proactiveActions}>
            {([['incorrect', '前提不对'], ['resolved', '这件事已想清楚']] as const).map(([action, label]) =>
              <button key={action} type="button" disabled={pending} onClick={() => sendFeedback(action)}>{label}</button>)}
          </div>
        </details>}
      </div>
      {why && <div className={styles.proactiveEvidence}><p>{why}</p>{sources.map(source => <blockquote key={(source.noteId ?? source.sessionId) + source.excerpt}>
        <a href={source.sessionId ? '/chat?session=' + encodeURIComponent(source.sessionId) : '/notes?highlight=' + encodeURIComponent(source.noteId || '')}>{source.title || '原文笔记'}</a>
        {' · '}<time dateTime={source.noteDate}>{new Date(source.noteDate).toLocaleDateString('zh-CN')}</time>
        <p>{source.excerpt}</p>
      </blockquote>)}</div>}
      {error && <p role="alert">{error}</p>}
    </div>
  </section>;
}
