import Chat from '../models/Chat';
import { ErrorHandler } from '../utils/errorHandler';
import { answerProactiveQuestion } from './proactiveQuestionAnswer';
import { IMessage } from '../types';
import { chatRelatedNoteRecallService } from './chatRelatedNoteRecallService';
import { chatService } from './chatService';
import { discoveryRetryRequestId, noteDiscoveryConversationService } from './noteDiscoveryConversationService';
import { trackProductEventBestEffort } from './productEventService';

type SessionSnapshot = ReturnType<typeof chatService.formatSession>;

type StreamAndCommitInput = {
  userId: string;
  messages: IMessage[];
  sessionId?: string;
  requestId?: string;
  retryOfRequestId?: string;
  title?: string;
  sourceNoteId?: string;
  questionId?: string;
  onChunk: (chunk: string) => boolean;
  onAborted?: () => Promise<void> | void;
};

type StreamAndCommitResult = {
  fullReply: string;
  session: SessionSnapshot;
};

const OPTIONAL_ENRICHMENT_TIMEOUT_MS = 3_000;

class ChatTurnCommitService {
  private getLastUserMessage(messages: IMessage[]): string {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === 'user' && typeof message.content === 'string' && message.content.trim()) {
        return message.content.trim();
      }
    }

    return '';
  }

  async streamAndCommit({
    userId,
    messages,
    sessionId,
    requestId,
    retryOfRequestId,
    title,
    sourceNoteId,
    questionId,
    onChunk,
    onAborted,
  }: StreamAndCommitInput): Promise<StreamAndCommitResult> {
    if (questionId) {
      return answerProactiveQuestion({ userId, questionId, requestId, sessionId, sourceNoteId, messages, onChunk });
    }
    const submitted = messages[messages.length - 1];
    const replayNoteTurn = () => sourceNoteId && requestId
      ? chatService.replayNoteTurn(userId, sourceNoteId, requestId, sessionId, submitted)
      : null;
    const noteReplay = await replayNoteTurn();
    if (noteReplay) {
      if (!onChunk(noteReplay.fullReply)) throw new Error('CHAT_STREAM_ABORTED');
      return noteReplay;
    }
    if (retryOfRequestId) requestId = discoveryRetryRequestId(retryOfRequestId);
    if (sessionId && requestId && !sourceNoteId) {
      const replay = await noteDiscoveryConversationService.replayExisting(userId, sessionId, requestId, retryOfRequestId ? messages : undefined);
      if (replay) {
        if (!onChunk(replay.fullReply)) throw new Error('CHAT_STREAM_ABORTED');
        return { fullReply: replay.fullReply, session: chatService.formatSession(replay.session as any) };
      }
    }
    const prepared = await chatService.prepareTurn(userId, messages, sessionId, sourceNoteId);
    messages = prepared.messages;
    if (prepared.sourceMode === 'multi_note_discovery' && sessionId && prepared.sourceSnapshots) {
      const result = await noteDiscoveryConversationService.execute({ userId, chatId: sessionId, requestId, retryOfRequestId,
        messages, sourceSnapshots: prepared.sourceSnapshots, baseVersion: prepared.baseVersion });
      if (!onChunk(result.fullReply)) {
        await onAborted?.();
        throw new Error('CHAT_STREAM_ABORTED');
      }
      return { fullReply: result.fullReply, session: chatService.formatSession(result.session as any) };
    }
    const stream = await chatService.streamChat(messages, userId, prepared.sourceSnapshot,
      prepared.sourceMode === 'proactive_question' ? prepared.sourceSnapshots : undefined);
    let fullReply = '';
    let aborted = false;

    const stopStream = async () => {
      try {
        if (stream && typeof (stream as AsyncGenerator).return === 'function') {
          await (stream as AsyncGenerator).return('');
        }
      } catch {}
    };

    try {
      for await (const chunk of stream) {
        if (!onChunk(chunk)) {
          aborted = true;
          await stopStream();
          break;
        }

        fullReply += chunk;
      }
    } finally {
      if (aborted) {
        await onAborted?.();
      }
    }

    if (aborted) {
      return Promise.reject(new Error('CHAT_STREAM_ABORTED'));
    }
    if (prepared.sourceNoteId && !fullReply.trim()) {
      throw ErrorHandler.createValidationError('这次没有收到回答，请重试');
    }

    const finalMessages: IMessage[] = [...messages, { role: 'assistant', content: fullReply,
      ...(prepared.sourceMode === 'proactive_question' && prepared.sourceSnapshots?.length ? { sourceSnapshots: prepared.sourceSnapshots } : {}),
      ...(prepared.sourceSnapshot ? { sourceSnapshot: prepared.sourceSnapshot } : {}),
    }];
    if (prepared.sourceMode === 'proactive_question' && sessionId) {
      const baseVersion = prepared.baseVersion ?? 0;
      const saved = await Chat.findOneAndUpdate({
        _id: sessionId,
        userId,
        sourceMode: 'proactive_question',
        ...(baseVersion ? { __v: baseVersion } : { $or: [{ __v: 0 }, { __v: { $exists: false } }] }),
      }, {
        $push: { messages: { $each: finalMessages.slice(-2) } },
        $inc: { __v: 1 },
      }, { new: true, runValidators: true });
      if (!saved) throw ErrorHandler.createValidationError('对话已更新，请重新打开后再发送。');
      trackProductEventBestEffort({ name: 'chat_turn_committed', userId, source: 'server', properties: {} });
      return { fullReply, session: chatService.formatSession(saved as unknown as SessionSnapshot) };
    }

    const userText = this.getLastUserMessage(messages);

    const enrichment = Promise.all([
      userText && fullReply.trim()
        ? chatService.summarizeTitle(userText, fullReply, userId).catch(() => title)
        : Promise.resolve(title),
      chatRelatedNoteRecallService.recallFromMessages({
        userId,
        messages: finalMessages,
      }).catch(() => undefined),
    ]);
    let enrichmentTimer: ReturnType<typeof setTimeout> | undefined;
    const enrichmentDeadline = new Promise<[string | undefined, unknown[] | undefined]>((resolve) => {
      enrichmentTimer = setTimeout(() => resolve([title, undefined]), OPTIONAL_ENRICHMENT_TIMEOUT_MS);
    });
    const [nextTitle, relatedNotes] = await Promise.race([enrichment, enrichmentDeadline]);
    if (enrichmentTimer) clearTimeout(enrichmentTimer);

    let savedSession: Awaited<ReturnType<typeof chatService.saveSession>>;
    try {
      savedSession = await chatService.saveSession(
        userId, sessionId, finalMessages, nextTitle || title, relatedNotes,
        { sourceNoteId: prepared.sourceNoteId, trustedSourceSnapshots: true,
          ...(prepared.sourceNoteId ? { noteTurn: { requestId, baseVersion: prepared.baseVersion } } : {}) },
      );
    } catch (error) {
      const replay = await replayNoteTurn();
      if (replay) return replay;
      throw error;
    }
    trackProductEventBestEffort({ name: 'chat_turn_committed', userId, source: 'server', properties: {} });

    return {
      fullReply,
      session: chatService.formatSession(savedSession),
    };
  }
}

export const chatTurnCommitService = new ChatTurnCommitService();
