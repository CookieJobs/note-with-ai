/*
Input: 用户身份、聊天历史、已准备的问题、笔记来源与流式回复
Output: 主动提问题组浏览、首答流式预览与提交恢复、来源预览、草稿恢复与聊天历史删除
Pos: frontend/src/app/chat 页面入口
Note: 一旦我被更新，务必更新我的开头注释，以及所属的文件夹的 README
*/
'use client';

import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { BookOpen, ChevronRight, FileText, X } from 'lucide-react';
import styles from './chat.module.scss';
import TopNavigation from '../../components/TopNavigation';
import ChatHistoryPanel from '../../components/ChatHistoryPanel';
import ChatMainContent from '../../components/ChatMainContent';
import ChatInputArea from '../../components/ChatInputArea';
import DeleteConfirmModal from '../../components/DeleteConfirmModal';
import { useChatSession } from '../../hooks/useChatSession';
import { useChatStream } from '../../hooks/useChatStream';
import CareAssistantPanel from '../../components/CareAssistantPanel';
import { noteDiscoveries } from '../../services/noteDiscoveries';
import ChatRelatedNotesPanel from '../../components/ChatRelatedNotesPanel';
import ChatNotePreview from '../../components/ChatNotePreview';
import { useAuthGuard } from '../../hooks/useAuthGuard';
import { usePanelDismiss } from '../../hooks/usePanelDismiss';
import { rememberChatSourceReturn, takeChatSourceReturn, type ChatSourceReturn } from '../../utils/chatSourceReturn';
import { useWorkspace } from '../../components/workspace/WorkspaceContext';
import type { CareIntro } from '../../types';
import { readCurrentProactiveQuestion, recordProactiveQuestionVisit, restoreProactiveQuestion,
  type ProactiveQuestion, type ProactiveQuestionResult, type QuestionCorrectionAction } from '../../services/proactiveQuestions';
import ProactiveQuestionEvidence from '../../components/ProactiveQuestionEvidence';
import ProactiveQuestionCard, { ProactiveQuestionSources } from '../../components/ProactiveQuestionCard';

type PendingAnswer = { owner: string; sessionId: string; question: Pick<ProactiveQuestion, 'id' | 'lead' | 'text'>; input: string };
type PreparedQuestions = { owner: string; questions: ProactiveQuestion[]; question: ProactiveQuestion; visitId: string; readMs: number };
type FeedbackUndo = { owner: string; action: QuestionCorrectionAction; requestId?: string };
const questionCapacity = 4;
const answerDraftKey = (owner: string) => `chat_pending_question_answer_${owner}`;

function readQuestions(data?: ProactiveQuestionResult): ProactiveQuestion[] {
  return data?.questions ?? (data?.question ? [data.question] : []);
}

function selectPreparedQuestion(owner: string, questions: ProactiveQuestion[], visitId: string, readMs: number,
  previous?: PreparedQuestions | null, selectedId = previous?.question.id): PreparedQuestions | null {
  const question = questions.find(item => item.id === selectedId) ?? questions[0];
  if (!question) return null;
  if (previous?.owner === owner && previous.question.id === question.id) {
    return { ...previous, questions, question };
  }
  return { owner, questions, question, visitId, readMs };
}

function ChatPageContent() {
  const workspace = useWorkspace();
  const registerChatNavigation = workspace?.registerChatNavigation;
  const searchParams = useSearchParams();
  const explicitSessionId = searchParams.get('session')?.trim() || '';
  const returnQuestionId = searchParams.get('question') || '';
  const explicitSessionHandled = useRef<string | null>(null);
  const [entryError, setEntryError] = useState('');
  const [careError, setCareError] = useState('');
  const router = useRouter();
  const [input, setInput] = useState('');
  const inputRef = useRef(input);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const draftRevision = useRef(0);
  const [prepared, setPrepared] = useState<PreparedQuestions | null>(null);
  const displayedVisit = useRef<string | null>(null);
  const [questionView, setQuestionView] = useState(0);
  const [answeringId, setAnsweringId] = useState<string | null>(null);
  const [questionNotice, setQuestionNotice] = useState('');
  const [feedbackUndo, setFeedbackUndo] = useState<FeedbackUndo | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState('');
  const undoRequest = useRef<AbortController | null>(null);
  const questionRevision = useRef(0);
  const focusQuestion = useRef(false);
  const [answeredSession, setAnsweredSession] = useState<string | null>(null);
  const [recoveringAnswer, setRecoveringAnswer] = useState<PendingAnswer | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ owner: string; ids: string[]; total: number } | null>(null);
  const [legacyCareOwner, setLegacyCareOwner] = useState<string | null>(null);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isRelatedNotesOpen, setIsRelatedNotesOpen] = useState(false);
  const [startingCare, setStartingCare] = useState(false);
  const [notePreview, setNotePreview] = useState<{ userId: string; sessionId: string; noteId: string } | null>(null);
  const { panelRef: relatedPanelRef, isModal: isRelatedNotesModal } = usePanelDismiss<HTMLDivElement>(isRelatedNotesOpen, () => setIsRelatedNotesOpen(false), 1199);

  useEffect(() => {
    if (!isRelatedNotesModal) setIsRelatedNotesOpen(false);
  }, [isRelatedNotesModal]);

  const { user, isClient } = useAuthGuard();
  const activeOwner = useRef(user?.id);
  activeOwner.current = user?.id;
  const deletion = pendingDelete?.owner === user?.id ? pendingDelete : null;
  const interactionLock = useRef<object | null>(null);
  useEffect(() => { interactionLock.current = null; setStartingCare(false); }, [user?.id]);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const mainCenterRef = useRef<HTMLDivElement>(null);
  const noteOpenerRef = useRef<HTMLElement | null>(null);
  const relatedFabRef = useRef<HTMLButtonElement>(null);
  const sourceReturnLoadedFor = useRef<string | null>(null);
  const sourceReturnApplied = useRef<ChatSourceReturn | null>(null);
  const questionPositionRestored = useRef<ChatSourceReturn | null>(null);
  const [sourceReturn, setSourceReturn] = useState<ChatSourceReturn | null>(null);
  const questionReturn = returnQuestionId && !explicitSessionId && sourceReturn?.userId === user?.id
    && sourceReturn?.kind === 'question' && sourceReturn.questionId === returnQuestionId ? sourceReturn : null;
  const selectedSessionIdRef = useRef<string | null>(null);

  // 使用自定义Hooks
  const {
    sessions,
    sessionsLoaded,
    sessionsError,
    sessionsLoading,
    retrySessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    currentSession,
    startNewSession: startNewSessionHook,
    deleteSessions,
    updateSessionMessages: updateSessionMessagesHook,
    addCareMessage
  } = useChatSession(user?.id);
  
  const {
    questionPreview,
    loading: streamBusy,
    activeSessionId,
    errorSessionId,
    error: streamError,
    retryableFailure,
    sendMessage: sendMessageHook,
  } = useChatStream((previousId, nextId) => {
    setCurrentSessionId(selectedId => selectedId === previousId ? nextId : selectedId);
  }, user?.id);

  const loading = streamBusy && activeSessionId === currentSessionId;
  const error = entryError || careError || (errorSessionId === currentSessionId ? streamError : '');
  const preview = notePreview?.userId === user?.id && notePreview?.sessionId === currentSessionId ? notePreview : null;
  const closeNotePreview = () => {
    setNotePreview(null);
    const opener = noteOpenerRef.current;
    requestAnimationFrame(() => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      else relatedFabRef.current?.focus({ preventScroll: true });
    });
  };
  const { panelRef: notePanelRef, isModal: isNoteModal } = usePanelDismiss<HTMLDivElement>(!!preview, closeNotePreview, 1199);
  useEffect(() => { setNotePreview(null); }, [user?.id, currentSessionId]);
  const modalPreview = !!preview && isNoteModal;
  useEffect(() => {
    const center = mainCenterRef.current;
    if (!center) return;
    center.inert = modalPreview;
    return () => { center.inert = false; };
  }, [modalPreview]);

  useEffect(() => {
    if (!explicitSessionId) {
      explicitSessionHandled.current = null;
      setEntryError('');
      return;
    }
    if (explicitSessionHandled.current === explicitSessionId) return;
    if (sessions.some(session => session.id === explicitSessionId)) {
      // Cache can render immediately, but only the server history completes
      // validation: a stale cached record may disappear when that arrives.
      if (sessionsLoaded) explicitSessionHandled.current = explicitSessionId;
      setEntryError('');
      setCurrentSessionId(explicitSessionId);
    } else {
      setCurrentSessionId('');
      if (sessionsLoaded) {
        explicitSessionHandled.current = explicitSessionId;
        setEntryError('无法打开这段对话：记录不存在、已删除或暂时无法读取。请重试。');
      }
    }
  }, [explicitSessionId, sessions, sessionsLoaded, setCurrentSessionId]);

  const messages = currentSession?.messages || [];
  const pendingAnswer = recoveringAnswer?.owner === user?.id && !explicitSessionId
    && (!currentSessionId || recoveringAnswer?.sessionId === currentSessionId) ? recoveringAnswer : null;
  const selectedQuestion = prepared && prepared.owner === user?.id && prepared.question.id === answeringId
    && !messages.length && !explicitSessionId ? prepared.question : null;
  const selectedQuestionId = selectedQuestion?.id;
  useEffect(() => {
    if (selectedQuestionId) composerRef.current?.focus({ preventScroll: true });
  }, [selectedQuestionId]);
  const openingQuestion = pendingAnswer?.question ?? selectedQuestion;
  const removePreparedQuestion = (owner: string, questionId: string, result?: ProactiveQuestionResult) => {
    if (activeOwner.current !== owner) return;
    const visitId = crypto.randomUUID();
    questionRevision.current++;
    setPrepared(previous => {
      const current = previous?.owner === owner ? previous : null;
      const remaining = current?.questions.filter(question => question.id !== questionId) ?? [];
      const supplied = result?.question;
      const questions = result?.questions ?? (supplied && supplied.id !== questionId && !remaining.some(question => question.id === supplied.id)
        ? [...remaining, supplied] : remaining);
      const oldIndex = current?.questions.findIndex(question => question.id === questionId) ?? 0;
      const nextId = current?.question.id === questionId ? questions[Math.min(Math.max(0, oldIndex), questions.length - 1)]?.id
        : current?.question.id;
      return selectPreparedQuestion(owner, questions, visitId, 0, current, nextId);
    });
  };
  const draftOpening = useMemo(() => openingQuestion
    ? [{ role: 'assistant' as const, content: [openingQuestion.lead, openingQuestion.text].filter(Boolean).join('\n') }]
    : null, [openingQuestion]);
  const shownMessages = questionPreview?.sessionId === currentSessionId && questionPreview
    ? questionPreview.messages : draftOpening ?? messages;
  const relatedNotes = currentSession?.relatedNotes || [];
  const sourceNoteId = currentSession?.sourceNoteId;
  const isNoteOpening = !!sourceNoteId && messages.length > 0 && !messages.some(message => message.role === 'user');
  const otherRelatedNotes = relatedNotes.filter(note => (note.noteId || note.id) !== sourceNoteId);
  // Historical messages may no longer carry their opening metadata. Only use the
  // saved care excerpt here; a later answer snapshot is not the original excerpt.
  const openingNote = messages[0]?.relatedNotes?.find(note => (note.noteId || note.id) === sourceNoteId)
    ?? relatedNotes.find(note => (note.noteId || note.id) === sourceNoteId && note.matchType === 'care_source');
  const latestSource = messages.slice().reverse().find(message => message.sourceSnapshot?.noteId === sourceNoteId)?.sourceSnapshot;
  const sourceTitle = latestSource?.title?.trim()
    || relatedNotes.find(note => (note.noteId || note.id) === sourceNoteId)?.title?.trim()
    || currentSession?.title?.trim()
    || '查看原笔记';

  useEffect(() => {
    selectedSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  const updateInput = (value: string) => {
    if (value !== inputRef.current) draftRevision.current++;
    inputRef.current = value;
    setInput(value);
  };

  const savePendingAnswer = (answer: PendingAnswer | null) => {
    setRecoveringAnswer(answer);
    if (!user?.id) return;
    try {
      const key = answerDraftKey(user.id);
      if (answer) sessionStorage.setItem(key, JSON.stringify(answer));
      else sessionStorage.removeItem(key);
    } catch {}
  };

  const restoredAnswerFor = useRef<string | null>(null);
  useEffect(() => {
    if (!user?.id || explicitSessionId || returnQuestionId || restoredAnswerFor.current === user.id) return;
    restoredAnswerFor.current = user.id;
    try {
      const stored = JSON.parse(sessionStorage.getItem(answerDraftKey(user.id)) ?? 'null') as PendingAnswer | null;
      if (stored?.owner !== user.id || typeof stored.input !== 'string' || !stored.question?.id) return;
      setRecoveringAnswer(stored);
      if (!inputRef.current) updateInput(stored.input);
    } catch {}
  }, [user?.id, explicitSessionId, returnQuestionId]);

  useEffect(() => {
    if (!user?.id) return;
    const target = user.id + ':' + returnQuestionId;
    if (sourceReturnLoadedFor.current === target) return;
    sourceReturnLoadedFor.current = target;
    setSourceReturn(takeChatSourceReturn(user.id, returnQuestionId || undefined));
  }, [user?.id, returnQuestionId]);

  useEffect(() => {
    if (!sourceReturn || sourceReturn.userId !== user?.id || sourceReturnApplied.current === sourceReturn) return;
    if (questionReturn) {
      if (draftRevision.current !== 0) return;
      sourceReturnApplied.current = questionReturn;
      updateInput(questionReturn.draft);
      return;
    }
    if (!sourceReturn.sessionId || (explicitSessionId && explicitSessionId !== sourceReturn.sessionId)) return;
    // History may arrive asynchronously; never substitute another conversation.
    if (!sessions.some((session) => session.id === sourceReturn.sessionId)) return;
    sourceReturnApplied.current = sourceReturn;
    setCurrentSessionId(sourceReturn.sessionId);
    updateInput(sourceReturn.draft);
  }, [explicitSessionId, questionReturn, sourceReturn, sessions, user?.id, setCurrentSessionId]);

  const rememberSourceReturn = () => {
    if (!user?.id || !currentSessionId) return;
    rememberChatSourceReturn({ userId: user.id, sessionId: currentSessionId, sessionTitle: currentSession?.title,
      draft: inputRef.current, scrollTop: chatScrollRef.current?.scrollTop ?? 0 });
  };

  const openSourceNote = (noteId: string) => {
    noteOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setIsRelatedNotesOpen(false);
    if (user?.id) setNotePreview({ userId: user.id, sessionId: currentSessionId, noteId });
  };

  const openFullNote = () => {
    if (!preview) return;
    rememberSourceReturn();
    const origin = user?.id && currentSessionId ? `&fromChat=${encodeURIComponent(currentSessionId)}` : '';
    router.push(`/notes?highlight=${encodeURIComponent(preview.noteId)}${origin}`);
  };

  const handleSourceLink = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
      || !(event.target instanceof Element)) return;
    const anchor = event.target.closest('a');
    if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('data-open-full-note')) return;
    const target = new URL(anchor.href, window.location.href);
    const noteId = target.searchParams.get('highlight');
    if (target.origin !== window.location.origin || target.pathname !== '/notes' || !noteId) return;
    if (anchor.hasAttribute('data-proactive-source') && user?.id && prepared?.owner === user.id
      && prepared.question.sourceNotes?.some(note => note.noteId === noteId)) {
      event.preventDefault();
      const { id } = prepared.question;
      rememberChatSourceReturn({ kind: 'question', userId: user.id, questionId: id, noteId, answering: answeringId === id,
        draft: inputRef.current, scrollTop: (selectedQuestion ? chatScrollRef.current?.scrollTop : anchor.closest(`.${styles.suggestionSlot}`)?.scrollTop) ?? 0 });
      router.push(`/notes?highlight=${encodeURIComponent(noteId)}&fromQuestion=${encodeURIComponent(id)}`);
      return;
    }
    event.preventDefault();
    openSourceNote(noteId);
  };

  const leaveExplicitSession = () => {
    // A deliberate selection supersedes the entry URL. Source return must reopen
    // the conversation the user actually left, rather than the old URL target.
    explicitSessionHandled.current = explicitSessionId;
    if (explicitSessionId || returnQuestionId) router.replace('/chat', { scroll: false });
  };

  const selectSession = (sessionId: string) => {
    setEntryError(''); setCareError(''); setAnsweredSession(null); setAnsweringId(null);
    leaveExplicitSession();
    setSourceReturn(null);
    selectedSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);
  };

  // 已保存的笔记绑定会话即使尚未提问也可从工作区恢复；普通本地空会话不展示。
  const nonEmptySessions = useMemo(() => sessions.filter(s => s.messages?.length > 0), [sessions]);

  const startNewSession = async () => {
    setQuestionView(value => value + 1);
    setAnsweringId(null);
    setQuestionNotice('');
    setFeedbackUndo(null);
    setEntryError(''); setCareError(''); setAnsweredSession(null);
    savePendingAnswer(null);
    leaveExplicitSession();
    setSourceReturn(null);
    // 检查当前会话是否已经是新对话（无消息）
    const isCurrentSessionEmpty = currentSession && !currentSession.sourceNoteId && (!currentSession.messages || currentSession.messages.length === 0);
    
    if (isCurrentSessionEmpty) {
      if (!openingQuestion) toast('你已经在新对话中了～');
      return;
    }

    if (user?.id) {
      await startNewSessionHook(user.id);
    }
  };

  const requestDelete = (ids: string[]) => {
    if (user?.id && ids.length) setPendingDelete({ owner: user.id, ids, total: ids.length });
  };

  const handleDeleteClick = (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    requestDelete([sessionId]);
  };

  const confirmDelete = async () => {
    if (!deletion) return;
    if (streamBusy && activeSessionId && deletion.ids.includes(activeSessionId)) {
      throw new Error('AI 正在回复，完成后再删除这段对话');
    }
    if (startingCare || (interactionLock.current && !streamBusy)) {
      throw new Error('对话正在保存，请稍后重试');
    }
    const result = await deleteSessions(deletion.ids);
    if (!result) return;

    if (result.deleted.includes(explicitSessionId)) {
      leaveExplicitSession();
      setSourceReturn(null);
      setEntryError('');
    }
    if (result.failed.length) {
      setPendingDelete({ ...deletion, ids: result.failed });
      if (deletion.total === 1) throw new Error('删除失败，请稍后重试');
      throw new Error(`已删除 ${deletion.total - result.failed.length} 段，${result.failed.length} 段删除失败。可重试失败项。`);
    }
    setPendingDelete(null);
    if (deletion.total > 1) toast(`已删除 ${deletion.total} 段对话`);
  };

  const handleSend = async (retryOfRequestId?: string, retryInput?: string) => {
    if (!user?.id || deletion || startingCare || interactionLock.current) return;
    if (entryError || (explicitSessionId && explicitSessionHandled.current !== explicitSessionId)) {
      toast('请先选择有效对话或开启新对话；你的草稿已保留。');
      return;
    }
    if (streamBusy) { toast('另一段对话正在回复，请等待完成后再发送；你的草稿已保留。'); return; }
    if (pendingAnswer && retryInput === undefined && inputRef.current.trim() !== pendingAnswer.input.trim()) {
      toast('请先确认上次首答的状态，再发送新消息。');
      return;
    }
    const token = {}; interactionLock.current = token;
    try {
    setCareError('');
    setAnsweredSession(null);
    setSourceReturn(null);
    
    const question = pendingAnswer?.question ?? selectedQuestion;
    let session = currentSession;
    if (!session || (question && !session.id.startsWith('local_'))) {
      session = await startNewSessionHook(user.id);
    }

    if (session) {
      selectedSessionIdRef.current = session.id;
      const submittedInput = retryInput ?? pendingAnswer?.input ?? inputRef.current;
      const preserveEditedDraft = retryInput !== undefined && inputRef.current !== retryInput;
      // Retain the exact submitted answer for idempotent recovery, even if the user edits the draft.
      let questionClosed = false;
      if (question && submittedInput.trim()) savePendingAnswer({ owner: user.id, sessionId: session.id,
        question: { id: question.id, lead: question.lead, text: question.text }, input: submittedInput });
      const sent = await sendMessageHook(
        submittedInput,
        session,
        user.id,
        updateSessionMessagesHook,
        setSessions,
        () => {
          if (!preserveEditedDraft && inputRef.current === submittedInput) updateInput('');
        },
        retryOfRequestId,
        question ? { id: question.id, opening: [question.lead, question.text].filter(Boolean).join('\n'), retry: !!pendingAnswer } : undefined,
        (code, sessionId) => {
          if (code === 'QUESTION_UNAVAILABLE' || code === 'QUESTION_ALREADY_ANSWERED') {
            questionClosed = true;
            savePendingAnswer(null);
            if (question) removePreparedQuestion(user.id, question.id);
            setAnsweringId(null);
            setAnsweredSession(sessionId ?? null);
          }
        },
      );
      if (sent && question) {
        savePendingAnswer(null);
        removePreparedQuestion(user.id, question.id);
        setAnsweringId(null);
      }
      if (!sent && (questionClosed || !preserveEditedDraft) && inputRef.current === '' && selectedSessionIdRef.current === session.id) {
        updateInput(submittedInput);
      }
    }
    } finally { if (interactionLock.current === token) interactionLock.current = null; }
  };

  const handleCareSend = async (text: string, intro?: CareIntro) => {
    if (startingCare) return;
    if (streamBusy) { toast('另一段对话正在回复，请等待完成后再开始笔记对话。'); return; }
    setStartingCare(true);
    setEntryError(''); setCareError('');
    leaveExplicitSession();
    setSourceReturn(null);
    try {
      await addCareMessage(text, intro);
    } catch (failure) {
      setCareError(`未能开始笔记对话：${failure instanceof Error ? failure.message : '保存失败'}。请重试或换一条笔记。`);
    } finally {
      setStartingCare(false);
    }
  };
  
  const navigationHandlers = useRef({ selectSession, startNewSession, handleDeleteClick, requestDelete });
  navigationHandlers.current = { selectSession, startNewSession, handleDeleteClick, requestDelete };
  const stableNavigation = useMemo(() => ({
    onSessionSelect: (id: string) => navigationHandlers.current.selectSession(id),
    onNewSession: () => navigationHandlers.current.startNewSession(),
    onDeleteSession: (event: React.MouseEvent, id: string) => navigationHandlers.current.handleDeleteClick(event, id),
    onDeleteSessions: (ids: string[]) => navigationHandlers.current.requestDelete(ids),
  }), []);
  const historyStatus: 'ready' | 'error' | 'loading' = sessionsLoaded ? 'ready' : sessionsError && !sessionsLoading ? 'error' : 'loading';
  const chatNavigation = useMemo(() => ({
    sessions: nonEmptySessions, currentSessionId, isClient, historyStatus, ...stableNavigation,
  }), [nonEmptySessions, currentSessionId, isClient, historyStatus, stableNavigation]);
  useEffect(() => registerChatNavigation?.(chatNavigation), [registerChatNavigation, chatNavigation]);

  useEffect(() => {
    const refresh = () => setQuestionView(value => value + 1);
    window.addEventListener('proactive-question-preference-change', refresh);
    return () => window.removeEventListener('proactive-question-preference-change', refresh);
  }, []);

  const owner = user?.id;
  const canShowLegacyCare = !!owner && !messages.length && !sourceNoteId && !explicitSessionId
    && currentSession?.sourceMode !== 'multi_note_discovery';
  const canRefreshQuestions = useRef(false);
  canRefreshQuestions.current = canShowLegacyCare && !openingQuestion && !streamBusy && !questionReturn
    && (prepared?.questions.length ?? 0) < questionCapacity;
  useEffect(() => {
    if (!owner || !canShowLegacyCare) return;
    const controller = new AbortController();
    let proactiveExperience = false;
    let reading = false;
    const load = async (initial: boolean) => {
      if (reading) return;
      const revision = draftRevision.current;
      const mutation = questionRevision.current;
      const start = performance.now();
      reading = true;
      // A replayed development effect can clean up before starting a network read.
      await Promise.resolve();
      if (controller.signal.aborted) return;
      try {
        const response = await readCurrentProactiveQuestion(controller.signal);
        if (!response.ok) return;
        const { data }: { data?: ProactiveQuestionResult & { experience: 'proactive' | 'legacy' } } = await response.json();
        if (controller.signal.aborted || questionRevision.current !== mutation) return;
        if (data?.experience === 'proactive') {
          proactiveExperience = true;
          const questions = readQuestions(data);
          const readMs = performance.now() - start;
          const visitId = crypto.randomUUID();
          if (!initial) {
            if (!canRefreshQuestions.current || undoRequest.current) return;
            setPrepared(current => current?.owner === owner || !inputRef.current
              ? selectPreparedQuestion(owner, questions, visitId, readMs, current) : current);
            return;
          }
          const returningToSameQuestion = questionReturn && questions.some(question => question.id === questionReturn.questionId);
          if (questions.length && draftRevision.current === revision && (questionReturn ? returningToSameQuestion : !inputRef.current)) {
            setQuestionNotice('');
            setPrepared(selectPreparedQuestion(owner, questions, visitId, readMs, null, questionReturn?.questionId));
            if (returningToSameQuestion && questionReturn.answering && sourceReturnApplied.current === questionReturn) {
              setAnsweringId(questionReturn.questionId);
            }
          } else {
            void recordProactiveQuestionVisit(visitId, false, readMs, !!questions.length).catch(() => {});
          }
          return;
        }
        if (data?.experience === 'legacy') {
          if (!initial) {
            setPrepared(null);
            setFeedbackUndo(null);
            proactiveExperience = false;
          }
          const availability = await noteDiscoveries.availability(controller.signal);
          if (!controller.signal.aborted) setLegacyCareOwner(availability.available === false ? owner : null);
        }
      } finally {
        reading = false;
      }
    };
    void load(true).catch(() => {});
    const timer = window.setInterval(() => {
      if (proactiveExperience && canRefreshQuestions.current && !undoRequest.current && document.visibilityState !== 'hidden') {
        void load(false).catch(() => {});
      }
    }, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      setLegacyCareOwner(null);
      setPrepared(null);
      setAnsweringId(null);
      setFeedbackUndo(null);
    };
  }, [owner, canShowLegacyCare, questionView, questionReturn]);

  useEffect(() => {
    if (!questionReturn || prepared?.question.id !== questionReturn.questionId || questionPositionRestored.current === questionReturn) return;
    const sourceLink = Array.from(mainCenterRef.current?.querySelectorAll<HTMLAnchorElement>('[data-proactive-source]') ?? [])
      .find(link => link.dataset.proactiveSource === questionReturn.noteId);
    if (!sourceLink) return;
    const scroller = sourceLink.closest(`.${styles.suggestionSlot}`) ?? chatScrollRef.current;
    if (scroller) scroller.scrollTop = questionReturn.scrollTop;
    questionPositionRestored.current = questionReturn;
  }, [prepared, questionReturn]);

  useEffect(() => {
    if (!canShowLegacyCare || streamBusy || pendingAnswer || !prepared || prepared.owner !== owner || displayedVisit.current === prepared.visitId) return;
    displayedVisit.current = prepared.visitId;
    void recordProactiveQuestionVisit(prepared.visitId, true, prepared.readMs, true, prepared.question.id).catch(() => {});
  }, [canShowLegacyCare, streamBusy, owner, prepared, pendingAnswer]);

  useEffect(() => {
    if (!prepared) return;
    const expiresAt = Math.min(...prepared.questions.map(question => Date.parse(question.expiresAt)));
    const timeout = setTimeout(() => {
      const now = Date.now();
      const questions = prepared.questions.filter(question => Date.parse(question.expiresAt) > now);
      questionRevision.current++;
      const next = selectPreparedQuestion(prepared.owner, questions, crypto.randomUUID(), 0, prepared);
      setPrepared(current => current === prepared ? next : current);
      if (next?.question.id !== prepared.question.id) {
        setQuestionNotice(next ? '已显示另一道可用问题。' : '这道问题已到期。');
        setAnsweringId(current => current === prepared.question.id ? null : current);
      }
    }, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [prepared]);

  const activeFeedback = canShowLegacyCare && feedbackUndo?.owner === owner ? feedbackUndo : null;
  useEffect(() => {
    setUndoBusy(false);
    setUndoError('');
    return () => {
      undoRequest.current?.abort();
      undoRequest.current = null;
    };
  }, [owner, canShowLegacyCare, questionView]);

  useEffect(() => {
    if (!focusQuestion.current) return;
    const target = mainCenterRef.current?.querySelector<HTMLElement>('[data-proactive-question-heading], [data-proactive-feedback]');
    if (target) {
      focusQuestion.current = false;
      target.focus({ preventScroll: true });
    }
  }, [activeFeedback, prepared]);

  const undoQuestionFeedback = async () => {
    if (!owner || !activeFeedback?.requestId || undoRequest.current) return;
    const controller = new AbortController();
    undoRequest.current = controller;
    questionRevision.current++;
    setUndoBusy(true);
    setUndoError('');
    try {
      const response = await restoreProactiveQuestion(activeFeedback.requestId, controller.signal);
      if (controller.signal.aborted) return;
      if (response.status === 404) {
        setFeedbackUndo({ ...activeFeedback, requestId: undefined });
        setUndoError('这个问题已不可恢复。');
        return;
      }
      if (!response.ok) throw new Error('question_feedback_undo_failed');
      const { data }: { data?: ProactiveQuestionResult } = await response.json();
      if (controller.signal.aborted) return;
      const visitId = crypto.randomUUID();
      setPrepared(current => {
        const previous = current?.owner === owner ? current : null;
        const remaining = previous?.questions ?? [];
        const restored = data?.question;
        const questions = data?.questions ?? (restored && !remaining.some(question => question.id === restored.id)
          ? [restored, ...remaining] : remaining);
        return selectPreparedQuestion(owner, questions, visitId, 0, previous, restored?.id);
      });
      setFeedbackUndo(null);
      setQuestionNotice('已撤销反馈。');
      focusQuestion.current = true;
    } catch {
      if (!controller.signal.aborted) setUndoError('暂时无法撤销反馈，请重试。');
    } finally {
      if (undoRequest.current === controller) {
        undoRequest.current = null;
        setUndoBusy(false);
      }
    }
  };

  // 如果是服务端渲染，或者正在验证用户身份，返回占位符但保留 TopNavigation 以防闪烁
  if (!isClient || !user) {
    return (
      <div className={`${styles.container} ${styles.emptyContainer}`}>
        {!workspace && <TopNavigation onMenuClick={() => setIsMobileSidebarOpen(true)} />}
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', flex: 1, color: '#888' }}>
          <div className="flex flex-col items-center gap-3">
            <div className="loading-spinner" style={{
              width: '24px',
              height: '24px',
              border: '3px solid rgba(0,0,0,0.1)',
              borderTopColor: '#333',
              borderRadius: '50%',
              animation: 'spin 1s linear infinite'
            }} />
            <span>{!isClient ? '正在加载…' : '正在验证用户身份…'}</span>
          </div>
          <style>{`
            @keyframes spin {
              to { transform: rotate(360deg); }
            }
          `}</style>
        </div>
      </div>
    );
  }

  const handleInputChange = (value: string) => {
    updateInput(value);
  };

  const handleSendClick = () => {
    handleSend();
  };

  const handleCareInsert = (text: string) => {
    updateInput(text);
  };

  const openAnsweredSession = async (id: string) => {
    if (sessions.some(session => session.id === id) || (await retrySessions())?.some(session => session.id === id)) {
      selectSession(id);
    } else {
      setCareError('暂时无法打开这段对话，请重试。你的草稿已保留。');
    }
  };

  const feedbackActions = activeFeedback && !openingQuestion && !streamBusy ? (
    <div className={styles.proactiveFeedback} data-proactive-feedback tabIndex={-1}>
      <span role="status">已标记为「{activeFeedback.action === 'incorrect' ? '前提不对' : '这件事已想清楚'}」。</span>
      {activeFeedback.requestId && <button type="button" disabled={undoBusy} onClick={() => void undoQuestionFeedback()}>
        {undoBusy ? '正在撤销…' : '撤销反馈'}
      </button>}
      {undoError && <p role="alert">{undoError}</p>}
    </div>
  ) : null;

  const showAnswerRecovery = Boolean((pendingAnswer && !streamBusy) || answeredSession);
  const showQuestionNotice = canShowLegacyCare && !openingQuestion && !!questionNotice;
  const proactiveSuggestion = canShowLegacyCare && !streamBusy && !openingQuestion && prepared?.owner === owner && prepared
    ? <ProactiveQuestionCard key={owner} question={prepared.question} feedbackUndo={feedbackActions}
        navigation={{
          position: prepared.questions.findIndex(question => question.id === prepared.question.id),
          total: prepared.questions.length,
          onNavigate: index => {
            const next = prepared.questions[index];
            if (!owner || !next) return;
            const visitId = crypto.randomUUID();
            setQuestionNotice('');
            setPrepared(current => current?.owner === owner && current.questions.some(question => question.id === next.id)
              ? selectPreparedQuestion(owner, current.questions, visitId, 0, current, next.id) : current);
          },
        }}
        onAnswer={() => {
          if (inputRef.current.trim()) { toast('发送或清空当前草稿后可回答'); return; }
          if (!user?.id) return;
          if (!currentSessionId?.startsWith('local_')) void startNewSessionHook(user.id);
          setAnsweringId(prepared.question.id);
        }}
        onDismiss={(feedback, result) => {
          if (!owner || activeOwner.current !== owner) return;
          removePreparedQuestion(owner, prepared.question.id, result);
          setAnsweringId(current => current === prepared.question.id ? null : current);
          setUndoError('');
          if (feedback) {
            focusQuestion.current = true;
            setQuestionNotice('');
            setFeedbackUndo({ owner, action: feedback, requestId: result?.replacement?.canRestore ? result.replacement.requestId : undefined });
          } else {
            setFeedbackUndo(null);
            setQuestionNotice('已移除不可用的问题。');
            composerRef.current?.focus();
          }
        }} />
    : showAnswerRecovery ? null : feedbackActions;

  const renderComposer = (suggestion?: ReactNode) => (
    <ChatInputArea inputRef={composerRef} beforeComposer={
      !proactiveSuggestion && showAnswerRecovery ? <div className={styles.proactiveActions}>
          {pendingAnswer && !streamBusy && <button type="button" onClick={() => void handleSend(undefined, pendingAnswer.input)}>确认并重试首答</button>}
          {answeredSession && <button type="button" disabled={sessionsLoading} onClick={() => void openAnsweredSession(answeredSession)}>打开已有对话</button>}
        </div> : undefined
    } input={input} loading={loading || startingCare} error={error}
      onInputChange={handleInputChange} onSend={handleSendClick} centered={shownMessages.length === 0}
      stableOpening={canShowLegacyCare && !openingQuestion}
      title={sourceNoteId && messages.length === 0 ? '围绕这篇笔记提问' : undefined}
      placeholder={openingQuestion ? '回复这个问题…' : isNoteOpening ? '接着聊聊你的想法，也可以问点别的…' : undefined}
      suggestionComponent={showQuestionNotice ? <>
        <p className={styles.proactiveNotice} aria-hidden="true">{questionNotice}</p>
        {proactiveSuggestion ?? suggestion}
      </> : proactiveSuggestion ?? suggestion}
      suggestionLabel={proactiveSuggestion || showQuestionNotice ? '回声内容区' : undefined} />
  );

  return (
    <div className={`${styles.container} ${shownMessages.length === 0 ? styles.emptyContainer : ''}`} onClickCapture={handleSourceLink}>
      {!workspace && <TopNavigation onMenuClick={() => setIsMobileSidebarOpen(true)} />}
      
      <div className={styles.bodyWrapper}>
        {!workspace && <ChatHistoryPanel
          key={user?.id}
          sessions={nonEmptySessions}
          currentSessionId={currentSessionId}
          isClient={isClient}
          historyStatus={historyStatus}
          isOpen={isMobileSidebarOpen}
          onClose={() => setIsMobileSidebarOpen(false)}
          onSessionSelect={selectSession}
          onNewSession={startNewSession}
          onDeleteSession={handleDeleteClick}
          onDeleteSessions={requestDelete}
        />}

        <div className={styles.mainCenter} ref={mainCenterRef}>
          {sourceNoteId ? (
            <section aria-label="正在讨论" className={isNoteOpening ? styles.openingContext : styles.sourceContext}>
              {isNoteOpening ? <h1>从一条笔记聊起</h1> : <>
                <div className={styles.sourceContextMain}>
                  <span className={styles.sourceContextLabel}>正在讨论</span>
                  <Link
                    href={`/notes?highlight=${encodeURIComponent(sourceNoteId)}`}
                    className={styles.sourceContextNote}
                    title={sourceTitle}
                  >
                    <FileText size={15} aria-hidden="true" />
                    <span className={styles.sourceContextTitle}>{sourceTitle}</span>
                    <ChevronRight size={14} aria-hidden="true" />
                  </Link>
                </div>
                <span className={styles.sourceContextHint}>每次提问读取最新保存的文字</span>
              </>}
            </section>
          ) : currentSession?.sourceMode === 'multi_note_discovery' ? (
            <p className={styles.scopeHint}>从笔记发现继续 · 每次提问读取来源最新保存的文字，历史回答保留当轮依据。</p>
          ) : null}
          <ChatMainContent
            messages={shownMessages}
            proactiveOpeningActions={selectedQuestion && !streamBusy && !pendingAnswer ? (
              <div className={styles.proactiveConversationContext}>
                <ProactiveQuestionSources question={selectedQuestion} compact />
                <div className={styles.proactiveActions}>
                  {!selectedQuestion.savedTextOnly && <ProactiveQuestionEvidence key={selectedQuestion.id} questionId={selectedQuestion.id} />}
                  <button type="button" onClick={() => { setAnsweringId(null); composerRef.current?.focus(); }}>返回问题卡片</button>
                </div>
              </div>
            ) : undefined}
            proactiveFirstAnswer={currentSession?.sourceMode === 'proactive_question'}
            sourceNoteId={sourceNoteId}
            openingNote={openingNote}
            isLoading={loading && (!draftOpening || !!questionPreview)}
            scrollContainerRef={chatScrollRef}
            restoreScrollTop={selectedQuestion && questionReturn?.questionId === selectedQuestion.id ? questionReturn.scrollTop
              : sourceReturn?.userId === user.id && sourceReturn.sessionId === currentSessionId ? sourceReturn.scrollTop : undefined}
          />

          {sessionsError && <div role="alert" className={styles.chatError}>{sessionsError} <button type="button" disabled={sessionsLoading} onClick={() => { void retrySessions(); }}>{sessionsLoading ? '正在重试…' : '重试加载对话'}</button></div>}
          {streamBusy && !loading && <p role="status" className={styles.streamNotice}>另一段对话正在回复，完成后可继续发送。你的草稿会保留。</p>}
          {retryableFailure?.sessionId === currentSessionId && <button type="button" disabled={streamBusy || startingCare} onClick={() => void handleSend(retryableFailure.requestId, retryableFailure.input)}>额度恢复后重新尝试这次提问</button>}
          <span aria-live="polite" className={styles.visuallyHidden}>{questionNotice || (prepared?.owner === owner && canShowLegacyCare && !streamBusy ? '有一个为你准备的问题。' : '')}</span>
          {renderComposer(canShowLegacyCare && !openingQuestion && !prepared && legacyCareOwner === user.id
            ? <CareAssistantPanel auto={true} onInsert={handleCareInsert} onSend={handleCareSend} cacheKey={`care_intro_cache_${user.id}`} />
            : undefined)}
        </div>

        {otherRelatedNotes.length > 0 && (
          <ChatRelatedNotesPanel
            hidden={!!preview}
            relatedNotes={otherRelatedNotes}
            className={styles.rightPanel}
            evidenceVisible={!sourceNoteId}
            onNoteClick={openSourceNote}
          />
        )}
        {preview && <ChatNotePreview userId={preview.userId} noteId={preview.noteId} panelRef={notePanelRef} isModal={isNoteModal}
          onClose={closeNotePreview} onOpenFull={openFullNote} />}
      </div>

      {!preview && otherRelatedNotes.length > 0 && (
        <button
          ref={relatedFabRef}
          type="button"
          className={styles.relatedNotesFab}
          onClick={() => setIsRelatedNotesOpen(true)}
        >
          <BookOpen size={16} />
          <span>相关笔记</span>
          <strong>{otherRelatedNotes.length}</strong>
        </button>
      )}

      {isRelatedNotesOpen && otherRelatedNotes.length > 0 && (
        <div className={styles.relatedNotesOverlay} onClick={() => setIsRelatedNotesOpen(false)}>
          <div ref={relatedPanelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="相关笔记" className={styles.relatedNotesDrawer} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={styles.relatedNotesClose}
              onClick={() => setIsRelatedNotesOpen(false)}
              aria-label="关闭相关笔记"
            >
              <X size={18} />
            </button>
            <ChatRelatedNotesPanel
              relatedNotes={otherRelatedNotes}
              className={styles.relatedNotesDrawerPanel}
              evidenceVisible={!sourceNoteId}
              onNoteClick={openSourceNote}
            />
          </div>
        </div>
      )}

      <DeleteConfirmModal
        key={user?.id}
        show={!!deletion}
        count={deletion?.ids.length}
        batch={(deletion?.total ?? 0) > 1}
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}

export default function ChatPage() {
  return <Suspense fallback={<div aria-label="正在加载对话" />}><ChatPageContent /></Suspense>;
}
