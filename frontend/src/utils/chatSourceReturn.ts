type SourceContext = {
  userId: string;
  scrollTop: number;
  draft: string;
} & (
  | { kind?: 'session'; sessionId: string; sessionTitle?: string; questionId?: never }
  | { kind: 'question'; questionId: string; noteId: string; answering: boolean; sessionId?: never; sessionTitle?: never }
);

export type ChatSourceReturn = SourceContext & { savedAt: number };

const storageKey = (userId: string) => `chat_source_return:${userId}`;

export function rememberChatSourceReturn(context: SourceContext): void {
  try {
    sessionStorage.setItem(storageKey(context.userId), JSON.stringify({ ...context, savedAt: Date.now() }));
  } catch {
    // A storage failure must not prevent opening the source note.
  }
}

// Notes may inspect this across multiple visits; only the chat page consumes it.
export function readChatSourceReturn(userId: string): ChatSourceReturn | null {
  try {
    const raw = sessionStorage.getItem(storageKey(userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const context = value as Partial<ChatSourceReturn>;
    if (context.userId !== userId
      || (context.sessionTitle !== undefined && typeof context.sessionTitle !== 'string')
      || typeof context.draft !== 'string' || typeof context.scrollTop !== 'number'
      || !Number.isFinite(context.scrollTop) || context.scrollTop < 0
      || typeof context.savedAt !== 'number' || !Number.isFinite(context.savedAt)
      || Date.now() - context.savedAt < 0 || Date.now() - context.savedAt > 30 * 60 * 1000) return null;
    if (context.kind === 'question') {
      if (typeof context.questionId !== 'string' || !context.questionId || typeof context.noteId !== 'string'
        || !context.noteId || typeof context.answering !== 'boolean' || context.sessionId !== undefined) return null;
    } else if ((context.kind !== undefined && context.kind !== 'session') || context.questionId !== undefined
      || typeof context.sessionId !== 'string' || !context.sessionId) return null;
    return context as ChatSourceReturn;
  } catch {
    return null;
  }
}

export function takeChatSourceReturn(userId: string, questionId?: string): ChatSourceReturn | null {
  const context = readChatSourceReturn(userId);
  if (context?.questionId !== questionId) return null;
  try {
    sessionStorage.removeItem(storageKey(userId));
  } catch {
    return null;
  }
  return context;
}
