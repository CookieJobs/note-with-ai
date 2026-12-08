import Chat from '../models/Chat';
import { logger } from '../utils/logger';
import { config } from '../config';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import { DiscoverySourceError } from './noteDiscoveryEvidenceService';
import { resolveProactiveQuestionEvidence } from './proactiveQuestionEvidence';
import { randomUUID } from 'node:crypto';
import { isObjectIdOrHexString } from 'mongoose';
import type { EvidenceInput } from '../types/noteDiscovery';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';

export interface PreparedQuestion {
  id: string;
  lead?: string | null;
  savedTextOnly?: boolean | null;
  text: string;
  whyNow: string;
  topicKey: string;
  angle: string;
  evidence: EvidenceInput[];
  answerEvidence?: { sessionId: string; messageId: string; excerpt: string }[] | null;
  checkedNoteVersions?: string[] | null;
  expiresAt: Date;
}
export interface ProactiveQuestionClaim {
  owner: string;
  epoch: number;
  changedVersion: number;
  token: string;
  dueAt: Date;
  currentQuestionId: string | null;
  questionSetVersion: number | null;
  preparedCount: number;
  canRetryArchive: boolean;
  archiveCursor?: string | null;
}

export const PROACTIVE_QUESTION_DEBOUNCE_MS = 120_000;
export const PROACTIVE_QUESTION_CAPACITY = 4;
const QUESTION_LIFETIME_MS = 7 * 86_400_000;

export const normalizeProactiveQuestionTopic = (value: string) => value.toLowerCase().replace(/[\s_\-\u00b7/]+/gu, '');

function appendPublishedTopic(question: PreparedQuestion, now: Date) {
  return { $each: [{ topicKey: question.topicKey, angle: question.angle, publishedAt: now }], $slice: -60 };
}

type QuestionFeedback = {
  _id: unknown; questionId?: string | null; questionText?: string | null; topicKey?: string | null; angle?: string | null;
  action?: string | null; requestId?: string | null; revokedAt?: Date | null; createdAt?: Date | null; recoverableReplacement?: boolean | null;
};

export function savedTextQuestion(feedback: QuestionFeedback, now: Date): PreparedQuestion | null {
  const text = feedback.questionText?.trim();
  const id = isObjectIdOrHexString(feedback.questionId) ? String(feedback.questionId) : String(feedback._id);
  if (!text || !isObjectIdOrHexString(id)) return null;
  return {
    id, text, savedTextOnly: true, evidence: [],
    whyNow: '这次从已保存的题面继续聊。',
    topicKey: feedback.topicKey || 'saved-question', angle: feedback.angle || 'original',
    expiresAt: new Date((feedback.createdAt?.getTime() ?? now.getTime()) + QUESTION_LIFETIME_MS),
  };
}

type QuestionInventory = {
  question?: PreparedQuestion | null;
  preparedQuestions?: readonly PreparedQuestion[] | null;
  spareQuestion?: PreparedQuestion | null;
  replacement?: { requestId: string; question?: PreparedQuestion | null; browse?: boolean | null } | null;
  feedback?: readonly QuestionFeedback[] | null;
};

export function browsableLegacyQuestion(state: QuestionInventory, now: Date) {
  const latest = state.feedback?.[state.feedback.length - 1];
  if (latest?.action !== 'replace' || !latest.requestId || latest.revokedAt) return null;
  const slot = state.replacement;
  if (slot?.requestId === latest.requestId) return slot.browse !== false ? slot.question ?? null : null;
  // Only recent legacy text-only swaps are eligible for automatic browsing.
  return !slot && !state.preparedQuestions && latest.createdAt && !latest.recoverableReplacement ? savedTextQuestion(latest, now) : null;
}

function questionCandidates(state: QuestionInventory, now: Date) {
  return [state.question, ...(state.preparedQuestions ?? []), state.spareQuestion, browsableLegacyQuestion(state, now)]
    .filter((question): question is PreparedQuestion => !!question && question.expiresAt > now);
}

export function writeQuestionInventory(questions: readonly PreparedQuestion[]) {
  return { question: questions[0] ?? null, preparedQuestions: questions.slice(1) };
}

export async function validateQuestionInventory(owner: string, state: QuestionInventory, now: Date) {
  const checked = await Promise.all(questionCandidates(state, now).map(async question => {
    const valid = await validateStoredQuestion(owner, question, now);
    return valid ? { question, evidence: valid.evidence } : null;
  }));
  const usedTopics = new Set<string>();
  const usedIds = new Set<string>();
  return checked.filter((item): item is NonNullable<typeof item> => {
    if (!item) return false;
    const topic = normalizeProactiveQuestionTopic(item.question.topicKey);
    if (usedTopics.has(topic) || usedIds.has(item.question.id)) return false;
    usedTopics.add(topic);
    usedIds.add(item.question.id);
    return true;
  }).slice(0, PROACTIVE_QUESTION_CAPACITY + 1);
}

export async function readQuestionInventory(owner: string) {
  return ProactiveQuestionState.findOne({ owner, automaticEnabled: true })
    .select('question preparedQuestions spareQuestion replacement questionSetVersion epoch changedVersion inputHash dueAt')
    .slice('feedback', -1).lean();
}

export function questionInventoryFence(state: NonNullable<Awaited<ReturnType<typeof readQuestionInventory>>>) {
  return {
    automaticEnabled: true,
    epoch: state.epoch,
    changedVersion: state.changedVersion,
    questionSetVersion: state.questionSetVersion ?? null,
  };
}

export async function ensureProactiveQuestionState(owner: string): Promise<void> {
  try {
    await ProactiveQuestionState.updateOne({ owner }, { $setOnInsert: { owner } }, { upsert: true });
  } catch (error) {
    // A worker and the settings endpoint can both initialize a new account.
    if ((error as { code?: number }).code !== 11000) throw error;
  }
}

export async function withdrawQuestionWithStaleNote(owner: string, noteId: string, revision?: number) {
  const evidence = { $elemMatch: { noteId, ...(revision === undefined ? {} : { revision: { $lt: revision } }) } };
  const results = await Promise.all([ProactiveQuestionState.updateOne({ owner, 'question.evidence': evidence }, {
    // Reconciliation advances the generation version only for changed text inputs.
    $unset: { question: 1 }, $inc: { questionSetVersion: 1 },
  }), ProactiveQuestionState.updateOne({ owner, 'preparedQuestions.evidence': evidence }, {
    $pull: { preparedQuestions: { evidence } }, $inc: { questionSetVersion: 1 },
  })]);
  const [primary, siblings] = results;
  return {
    ...primary,
    matchedCount: Math.max(primary.matchedCount, siblings.matchedCount),
    modifiedCount: Math.max(primary.modifiedCount, siblings.modifiedCount),
  };
}

export async function withdrawQuestionWithStaleNoteBestEffort(owner: string, noteId: string, revision?: number): Promise<void> {
  try {
    const stale = { $elemMatch: { noteId, ...(revision === undefined ? {} : { revision: { $lt: revision } }) } };
    await Promise.all([
      withdrawQuestionWithStaleNote(owner, noteId, revision),
      ProactiveQuestionState.updateOne({ owner, 'replacement.question.evidence': stale }, {
        $unset: { 'replacement.question': 1 }, $inc: { questionSetVersion: 1 },
      }),
      ProactiveQuestionState.updateOne({ owner, 'spareQuestion.evidence': stale }, {
        $unset: { spareQuestion: 1, refillForQuestionId: 1 }, $inc: { questionSetVersion: 1 },
      }),
    ]);
  } catch { logger.warn('主动提问来源失效通知失败，等待 Worker 复核'); }
}

export const PROACTIVE_QUESTION_LEASE_MS = 120_000;

export async function claimProactiveQuestion(owner: string, now: Date): Promise<ProactiveQuestionClaim | null> {
  const token = randomUUID();
  const state = await ProactiveQuestionState.findOneAndUpdate({
    owner,
    automaticEnabled: true,
    $expr: { $and: [
      { $gt: ['$changedVersion', '$scannedVersion'] },
      { $lt: [{ $size: { $ifNull: ['$preparedQuestions', []] } }, PROACTIVE_QUESTION_CAPACITY - 1] },
    ] },
    $and: [
      { $or: [
        { dueAt: { $lte: now } },
        ...(config.AGENT_USAGE_LIMITS_DISABLED ? [{ deferredReason: { $in: ['daily_limit', 'budget_exhausted'] } }] : []),
      ] },
      { $or: [{ lease: null }, { 'lease.expiresAt': { $lte: now } }] },
    ],
  }, {
    $set: { lease: { token, expiresAt: new Date(now.getTime() + PROACTIVE_QUESTION_LEASE_MS) } },
  }, { new: true }).lean();
  if (!state) return null;
  return {
    owner, epoch: state.epoch, changedVersion: state.changedVersion, token, dueAt: state.dueAt ?? now,
    currentQuestionId: state.question?.id ?? null,
    questionSetVersion: state.questionSetVersion ?? null,
    preparedCount: Number(!!state.question) + (state.preparedQuestions?.length ?? 0),
    canRetryArchive: state.refillForQuestionId !== (state.question?.id ?? null),
    archiveCursor: state.archiveCursor,
  };
}

export async function completeProactiveQuestion(claim: ProactiveQuestionClaim, question: PreparedQuestion | null, now: Date,
  outcome = question ? 'ready' : 'no_result', options: { archiveCursor?: string; retryAt?: Date } = {}): Promise<boolean> {
  const result = await ProactiveQuestionState.updateOne({
    owner: claim.owner,
    automaticEnabled: true,
    epoch: claim.epoch,
    changedVersion: claim.changedVersion,
    'lease.token': claim.token,
    'lease.expiresAt': { $gt: now },
    'question.id': claim.currentQuestionId,
    questionSetVersion: claim.questionSetVersion,
  }, {
    $set: { scannedVersion: claim.changedVersion, failureCount: 0, lastOutcome: outcome,
      ...(question && !claim.currentQuestionId ? writeQuestionInventory([question]) : {}),
      ...(!question ? { refillForQuestionId: claim.currentQuestionId } : {}),
      ...(options.archiveCursor !== undefined ? { archiveCursor: options.archiveCursor } : {}),
      ...(options.retryAt ? { dueAt: options.retryAt } : {}),
    },
    $inc: { ...(options.retryAt ? { changedVersion: 1 } : {}), ...(question ? { questionSetVersion: 1 } : {}) },
    ...(question ? { $push: { recentTopics: appendPublishedTopic(question, now),
      ...(claim.currentQuestionId ? { preparedQuestions: question } : {}),
    } } : {}),
    $unset: { lease: 1, deferredReason: 1, ...(options.retryAt ? {} : { dueAt: 1 }),
      ...(question ? { refillForQuestionId: 1 } : {}),
    },
  });
  return result.modifiedCount === 1;
}

export async function validateStoredQuestion(owner: string, question: PreparedQuestion, now: Date) {
  if (question.expiresAt <= now || await Chat.exists({ userId: owner, questionId: question.id })) return null;
  try { return await resolveProactiveQuestionEvidence(owner, question); }
  catch (error) {
    if (!(error instanceof DiscoverySourceError) || error.code === 'read_failed') throw error;
    return null;
  }
}

export async function readPreparedQuestion(owner: string, now: Date): Promise<PreparedQuestion | null> {
  const state = await ProactiveQuestionState.findOne({
    owner, automaticEnabled: true, 'question.expiresAt': { $gt: now },
  }, { question: 1 }).lean();
  if (!state?.question) return null;
  const { answerEvidence, checkedNoteVersions, ...question } = state.question;
  return {
    ...question,
    ...(answerEvidence ? { answerEvidence: Array.from(answerEvidence) } : {}),
    ...(checkedNoteVersions ? { checkedNoteVersions } : {}),
  };
}

async function visibleInventory(owner: string) {
  if (await isDiscoveryUserCleaningUp(owner)) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await readQuestionInventory(owner);
    if (!state) return null;
    const questions = await validateQuestionInventory(owner, state, new Date());
    if (!questions.length || await ProactiveQuestionState.exists({ owner, ...questionInventoryFence(state) })) {
      return { state, questions };
    }
  }
  return null;
}

export async function visibleQuestions(owner: string) {
  return (await visibleInventory(owner))?.questions ?? [];
}

export async function visibleQuestion(owner: string, questionId?: string) {
  const visible = await visibleInventory(owner);
  if (!visible) return null;
  const { state, questions } = visible;
  const item = questionId ? questions.find(item => item.question.id === questionId) : questions[0];
  return item ? { ...item, state, questions } : null;
}
