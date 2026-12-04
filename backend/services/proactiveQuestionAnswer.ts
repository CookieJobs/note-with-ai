import { trackProductEventBestEffort } from './productEventService';
import { resolveProactiveQuestionEvidence } from './proactiveQuestionEvidence';
import { createHash, randomUUID } from 'node:crypto';
import Chat from '../models/Chat';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { hasProactiveQuestionAccess } from './proactiveQuestionRollout';
import type { IMessage, IChat } from '../types';
import { ErrorHandler } from '../utils/errorHandler';
import { chatService } from './chatService';
import { visibleQuestion } from './proactiveQuestionStore';

const unavailable = () => ErrorHandler.createValidationError('这个问题已不可用，你可以把草稿作为普通消息发送。', { code: 'QUESTION_UNAVAILABLE' });

export async function answerProactiveQuestion(input: {
  userId: string;
  questionId: string;
  requestId?: string;
  sessionId?: string;
  sourceNoteId?: string;
  messages: IMessage[];
  onChunk: (chunk: string) => boolean;
}) {
  const { userId, questionId, requestId, onChunk } = input;
  const message = input.messages[input.messages.length - 1];
  if (input.sessionId || input.sourceNoteId || !requestId || message?.role !== 'user' || !message.content.trim()) {
    throw ErrorHandler.createValidationError('请在新对话中回答这个问题');
  }
  const answer = message.content.trim();
  const answerHash = createHash('sha256').update(answer).digest('hex');
  const identity = { userId, questionId, sourceMode: 'proactive_question' };
  const replay = async () => {
    const chat = await Chat.findOne(identity).select('+questionRequestId +questionAnswerHash');
    if (!chat) return null;
    if (chat.questionRequestId !== requestId || chat.questionAnswerHash !== answerHash) {
      throw ErrorHandler.createValidationError('这个问题已在另一段对话中回答。', {
        code: 'QUESTION_ALREADY_ANSWERED', sessionId: chat.id,
      });
    }
    const fullReply = chat.messages[2]?.content ?? '';
    const record = chat.toObject();
    delete record.questionRequestId;
    delete record.questionAnswerHash;
    delete record.questionTopicKey;
    delete record.questionAngle;
    onChunk(fullReply);
    return { fullReply, session: chatService.formatSession(record as unknown as IChat) };
  };
  if (!await hasProactiveQuestionAccess(userId)) throw unavailable();
  const committed = await replay();
  if (committed) return committed;
  const visible = await visibleQuestion(userId);
  if (!visible || visible.question.id !== questionId) throw unavailable();
  const token = randomUUID();
  const now = new Date();
  const claimed = await ProactiveQuestionState.updateOne({
    owner: userId, automaticEnabled: true, 'question.id': questionId, 'question.expiresAt': { $gt: now },
    $or: [{ answerLease: null }, { 'answerLease.expiresAt': { $lte: now } }],
  }, { $set: { answerLease: { questionId, token, expiresAt: new Date(now.getTime() + 240_000) } } });
  if (!claimed.modifiedCount) {
    const winner = await replay();
    if (winner) return winner;
    throw ErrorHandler.createValidationError('这个问题正在另一端提交，请稍后再试。', { code: 'QUESTION_ANSWER_IN_PROGRESS' });
  }
  try {
    const winner = await replay();
    if (winner) return winner;
    const opening = [visible.question.lead, visible.question.text].filter(Boolean).join('\n');
    const messages: IMessage[] = [{ role: 'assistant', content: opening }, { role: 'user', content: answer }];
    const { notes, answers } = await resolveProactiveQuestionEvidence(userId, visible.question);
    const sourceSnapshots = notes.map(source => ({
      ...source,
      contentText: visible.question.evidence.filter(item => item.noteId === source.noteId).map(item => item.excerpt).join('\n'),
    }));
    const stream = await chatService.streamChat(messages, userId, undefined, sourceSnapshots, answers.map(item => item.excerpt));
    let fullReply = '';
    for await (const chunk of stream) {
      // Keep the admitted answer running through a disconnected response, so the
      // request can replay its committed result without calling the model again.
      onChunk(chunk);
      fullReply += chunk;
    }
    if (!fullReply.trim()) throw ErrorHandler.createExternalApiError('回复为空，请重试。', 'DeepSeek');
    const current = await visibleQuestion(userId);
    if (!await hasProactiveQuestionAccess(userId) || current?.question.id !== questionId || !await ProactiveQuestionState.exists({
      owner: userId, 'answerLease.token': token, 'answerLease.expiresAt': { $gt: new Date() },
    })) throw unavailable();
    // The committed Chat is the answer index and replay record together. No empty chat is visible.
    const chat = await Chat.create({ ...identity, questionRequestId: requestId, questionAnswerHash: answerHash,
      questionTopicKey: visible.question.topicKey, questionAngle: visible.question.angle,
      selectedSourceIds: sourceSnapshots.map(source => source.noteId),
      title: visible.question.text, messages: [...messages, { role: 'assistant', content: fullReply, sourceSnapshots }] });
    trackProductEventBestEffort({ userId, name: 'proactive_question_answered', source: 'server', properties: {} });
    await ProactiveQuestionState.updateOne({ owner: userId, 'question.id': questionId }, {
      $unset: { question: 1 }, $inc: { changedVersion: 1 }, $set: { dueAt: new Date(Date.now() + 120_000) },
    });
    const record = chat.toObject();
    delete record.questionRequestId;
    delete record.questionAnswerHash;
    delete record.questionTopicKey;
    delete record.questionAngle;
    return { fullReply, session: chatService.formatSession(record as unknown as IChat) };
  } finally {
    await ProactiveQuestionState.updateOne({ owner: userId, 'answerLease.token': token }, { $unset: { answerLease: 1 } });
  }
}
