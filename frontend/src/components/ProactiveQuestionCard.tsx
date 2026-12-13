'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, Ellipsis, FileText, Info, MessageCircle } from 'lucide-react';
import ProactiveQuestionEvidence from './ProactiveQuestionEvidence';
import { authFetch } from '../utils/auth';
import styles from '../app/chat/chat.module.scss';
import type { ProactiveQuestion, ProactiveQuestionResult, QuestionCorrectionAction } from '../services/proactiveQuestions';

export type { ProactiveQuestion } from '../services/proactiveQuestions';

const feedbackOptions = [
  ['incorrect', '前提不对'],
  ['resolved', '这件事已想清楚'],
] as const;

function presentQuestion(text: string) {
  if (text.length < 78 || !/[？?]$/u.test(text)) return { prompt: text, context: '' };
  // Older questions may embed a long setup before a complete question. Split only
  // at an explicit sentence or dash boundary, keeping the original for the chat.
  const boundaries = Array.from(text.matchAll(/——|。/gu));
  const boundary = boundaries.at(-1);
  if (!boundary || boundary.index === undefined) return { prompt: text, context: '' };
  const prompt = text.slice(boundary.index + boundary[0].length).trim();
  if (boundary.index < 24 || !/^(?:当|如果|假如|你|对你|在)/u.test(prompt)) return { prompt: text, context: '' };
  const context = text.slice(0, boundary.index + (boundary[0] === '。' ? 1 : 0)).trim();
  return { prompt, context };
}

type DetailsProps = {
  question: ProactiveQuestion;
  onAnswer: () => void;
  onDismiss: (feedback: QuestionCorrectionAction | null, result?: ProactiveQuestionResult) => void;
};

export default function ProactiveQuestionCard({ question, onAnswer, onDismiss, navigation, feedbackUndo }: DetailsProps & {
  navigation?: { position: number; total: number; onNavigate: (index: number) => void };
  feedbackUndo?: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const infoDialog = useRef<HTMLDialogElement>(null);
  const labelId = useId();
  const infoTitleId = useId();
  const contentId = useId();
  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const focusOnBoundary = useRef<'previous' | 'next' | null>(null);
  useEffect(() => {
    if (!focusOnBoundary.current) return;
    (focusOnBoundary.current === 'previous' ? previousButton : nextButton).current?.focus({ preventScroll: true });
    focusOnBoundary.current = null;
  }, [question.id]);
  const navigate = (index: number, button: HTMLButtonElement) => {
    if (document.activeElement === button) {
      if (index === 0) focusOnBoundary.current = 'next';
      else if (index === (navigation?.total ?? 0) - 1) focusOnBoundary.current = 'previous';
    }
    navigation?.onNavigate(index);
  };
  return <section data-workspace-reveal="" className={styles.proactiveQuestion} aria-labelledby={labelId}>
    <div className={styles.proactiveHeader}>
      <div id={labelId} className={styles.proactiveLabel}>
        <span className={styles.proactiveMark}><MessageCircle size={16} aria-hidden="true" /></span>
        回声
      </div>
      <div className={styles.proactiveHeaderActions}>
        <button type="button" className={styles.proactiveInfoButton} aria-haspopup="dialog"
          onClick={() => infoDialog.current?.showModal()}>
          <Info size={15} aria-hidden="true" />功能说明
        </button>
        <button type="button" className={styles.proactiveInfoButton}
          aria-controls={contentId} aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
          {collapsed ? '继续查看' : '收起'}
        </button>
      </div>
    </div>
    <dialog ref={infoDialog} className={styles.proactiveInfoDialog} aria-labelledby={infoTitleId}>
      <header>
        <h2 id={infoTitleId}>关于回声</h2>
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
            <p>AI 回看两篇笔记里的具体表述，也会核对后来的相关记录和你之前在「回声」里的回答。</p>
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
      <p className={styles.proactiveInfoNote}>你可以点「来自笔记」看原文，或点「为什么问我」看依据。准备了多道问题时，可逐题浏览，挑一题回答。</p>
      <footer><button type="button" onClick={() => infoDialog.current?.close()}>知道了</button></footer>
    </dialog>
    <div id={contentId} className={styles.proactiveContent} hidden={collapsed}>
      {navigation && navigation.total > 1 && <nav className={styles.proactivePager} aria-label="浏览已准备的问题">
        <button type="button" ref={previousButton} disabled={navigation.position === 0}
          onClick={event => navigate(navigation.position - 1, event.currentTarget)}>
          <ChevronLeft size={17} aria-hidden="true" />上一题
        </button>
        <span aria-live="polite" aria-atomic="true">{`第 ${navigation.position + 1} / ${navigation.total} 题`}</span>
        <button type="button" ref={nextButton} disabled={navigation.position + 1 === navigation.total}
          onClick={event => navigate(navigation.position + 1, event.currentTarget)}>
          下一题<ChevronRight size={17} aria-hidden="true" />
        </button>
      </nav>}
      <QuestionDetails key={question.id} question={question} onAnswer={onAnswer} onDismiss={onDismiss} collapsed={collapsed} />
      {feedbackUndo}
    </div>
  </section>;
}

function QuestionDetails({ question, onAnswer, onDismiss, collapsed }: DetailsProps & { collapsed: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const firstActionRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const { prompt, context } = presentQuestion(question.text);
  const feedbackIds = useRef(new Map<QuestionCorrectionAction, string>());

  useEffect(() => {
    if (collapsed) { setMoreOpen(false); return; }
    if (!moreOpen) return;
    firstActionRef.current?.focus({ preventScroll: true });
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !moreRef.current?.contains(event.target)) setMoreOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [collapsed, moreOpen]);

  async function sendFeedback(action: QuestionCorrectionAction) {
    const requestId = feedbackIds.current.get(action) ?? crypto.randomUUID();
    feedbackIds.current.set(action, requestId);
    setPending(true);
    setError('');
    try {
      const response = await authFetch('/api/chat/proactive-question/' + question.id + '/feedback', {
        method: 'POST', body: JSON.stringify({ action, requestId }),
      });
      if (response.status === 404) { onDismiss(null); return; }
      if (!response.ok) throw new Error('proactive_question_request_failed');
      const { data }: { data?: ProactiveQuestionResult } = await response.json();
      onDismiss(action, data);
    } catch { setError('暂时无法完成，请重试。'); }
    finally { setPending(false); }
  }

  return <>
      <div className={styles.proactiveQuestionText}>
        <h2 tabIndex={-1} data-proactive-question-heading
          className={prompt.length > 78 ? styles.proactiveLongPrompt : styles.proactivePrompt}>{prompt}</h2>
        {question.lead && <p className={styles.proactiveLead}>{question.lead}</p>}
        {context && <p className={styles.proactiveLead}>{context}</p>}
      </div>
      <ProactiveQuestionSources question={question} />
      <div className={styles.proactiveFooter}>
        <div className={styles.proactiveActions}>
          <button type="button" className={styles.proactivePrimary} disabled={pending} onClick={onAnswer}>回答这个问题</button>
          {!question.savedTextOnly && <ProactiveQuestionEvidence questionId={question.id} />}
        </div>
        <div className={styles.proactiveMore} ref={moreRef}
          onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false); }}
          onKeyDown={event => {
            if (event.key !== 'Escape' || !moreOpen) return;
            event.preventDefault();
            setMoreOpen(false);
            moreTriggerRef.current?.focus({ preventScroll: true });
          }}>
          <button type="button" ref={moreTriggerRef} className={styles.proactiveMoreTrigger}
            aria-expanded={moreOpen} aria-controls={menuId} onClick={() => setMoreOpen(value => !value)}>
            <Ellipsis size={16} aria-hidden="true" />更多操作
          </button>
          {moreOpen && <div id={menuId} role="group" aria-label="问题操作" className={styles.proactiveMorePanel}>
            {feedbackOptions.map(([action, label], index) => <button key={action} type="button" disabled={pending}
              ref={index === 0 ? firstActionRef : undefined} onClick={() => void sendFeedback(action)}>
              {label}
            </button>)}
            {error && <p role="alert">{error}</p>}
          </div>}
        </div>
      </div>
  </>;
}

export function ProactiveQuestionSources({ question, compact = false }: { question: ProactiveQuestion; compact?: boolean }) {
  if (!question.sourceNotes?.length) return null;
  return <div className={compact ? styles.proactiveConversationSources : styles.proactiveSources} aria-label="来自笔记">
    <span>来自笔记</span>
    <ul>{question.sourceNotes.map(note => <li key={note.noteId}>
      <Link className={styles.proactiveSourceLink} data-proactive-source={note.noteId}
        href={'/notes?highlight=' + encodeURIComponent(note.noteId)} prefetch={false}>
        <FileText size={15} aria-hidden="true" />
        <span>{note.title || '无标题笔记'}</span>
        {!note.title && <time dateTime={note.noteDate}>{new Date(note.noteDate).toLocaleDateString('zh-CN')}</time>}
        <ChevronRight className={styles.proactiveSourceArrow} size={14} aria-hidden="true" />
      </Link>
    </li>)}</ul>
  </div>;
}
