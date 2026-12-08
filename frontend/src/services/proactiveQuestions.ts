import { authFetch } from '../utils/auth';

export const proactiveQuestionEndpoint = '/api/chat/proactive-question';

export function readCurrentProactiveQuestion(signal: AbortSignal) {
  return authFetch(proactiveQuestionEndpoint + '/current', { signal });
}

export function readProactiveQuestionPreferences(signal: AbortSignal) {
  return authFetch(proactiveQuestionEndpoint + '/preferences', { signal });
}

export function recordProactiveQuestionVisit(visitId: string, displayed: boolean, readMs: number, ready: boolean, questionId?: string) {
  return authFetch(proactiveQuestionEndpoint + '/visit', {
    method: 'POST', body: JSON.stringify({ visitId, displayed, ready, questionId, readMs: Math.min(120_000, readMs) }),
  });
}

export type QuestionFeedbackAction = 'replace' | 'incorrect' | 'resolved';
export type QuestionCorrectionAction = Exclude<QuestionFeedbackAction, 'replace'>;
export type QuestionReplacement = {
  requestId: string;
  action?: QuestionFeedbackAction;
  text?: string;
  lead?: string | null;
  savedTextOnly?: boolean;
  canRestore: boolean;
};

export interface ProactiveQuestion {
  id: string;
  text: string;
  lead?: string;
  savedTextOnly?: boolean;
  expiresAt: string;
  sourceNotes?: { noteId: string; title: string; noteDate: string }[];
}

export type ProactiveQuestionResult = {
  question?: ProactiveQuestion | null;
  questions?: ProactiveQuestion[];
  replacement?: QuestionReplacement;
};

export function restoreProactiveQuestion(requestId: string, signal: AbortSignal) {
  return authFetch(proactiveQuestionEndpoint + '/restore', {
    method: 'POST', body: JSON.stringify({ requestId }), signal,
  });
}
