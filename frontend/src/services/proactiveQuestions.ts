import { authFetch } from '../utils/auth';

export const proactiveQuestionEndpoint = '/api/chat/proactive-question';

export function readCurrentProactiveQuestion(signal: AbortSignal) {
  return authFetch(proactiveQuestionEndpoint + '/current', { signal });
}

export function readProactiveQuestionPreferences(signal: AbortSignal) {
  return authFetch(proactiveQuestionEndpoint + '/preferences', { signal });
}

export function recordProactiveQuestionVisit(visitId: string, displayed: boolean, readMs: number) {
  return authFetch(proactiveQuestionEndpoint + '/visit', {
    method: 'POST', body: JSON.stringify({ visitId, displayed, readMs: Math.min(120_000, readMs) }),
  });
}
