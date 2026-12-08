import Chat from '../models/Chat';
import type { PreparedQuestion } from './proactiveQuestionStore';
import { DiscoverySourceError, resolveDiscoveryEvidence } from './noteDiscoveryEvidenceService';

export async function resolveProactiveQuestionEvidence(owner: string, question: PreparedQuestion) {
  // Only the server can put an old feedback record into this mode.
  if (question.savedTextOnly === true) return { evidence: [], notes: [], answers: [] };
  const notes = await resolveDiscoveryEvidence(owner, question.evidence);
  const answers = await Promise.all((question.answerEvidence ?? []).map(async item => {
    const chat = await Chat.findOne({ _id: item.sessionId, userId: owner, sourceMode: 'proactive_question' })
      .select('messages createdAt').lean();
    const message = chat?.messages[1];
    if (!message || String(message._id) !== item.messageId || message.role !== 'user' || !message.content.includes(item.excerpt)) {
      throw new DiscoverySourceError('unavailable');
    }
    return { ...item, title: '你在对话里的回答', noteDate: chat.createdAt.toISOString(), sourceKind: 'answer' as const };
  }));
  return {
    evidence: [...notes.evidence.map(item => ({ ...item, sourceKind: 'note' as const })), ...answers],
    notes: notes.sources,
    answers,
  };
}
