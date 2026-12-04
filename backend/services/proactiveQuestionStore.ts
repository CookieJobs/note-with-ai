import Chat from '../models/Chat';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import { DiscoverySourceError } from './noteDiscoveryEvidenceService';
import { resolveProactiveQuestionEvidence } from './proactiveQuestionEvidence';
import { randomUUID } from 'node:crypto';
import type { EvidenceInput } from '../types/noteDiscovery';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';

export interface PreparedQuestion {
  id: string;
  lead?: string | null;
  text: string;
  whyNow: string;
  topicKey: string;
  angle: string;
  evidence: EvidenceInput[];
  answerEvidence?: { sessionId: string; messageId: string; excerpt: string }[];
  checkedNoteVersions?: string[];
  expiresAt: Date;
}
export interface ProactiveQuestionClaim {
  owner: string;
  epoch: number;
  changedVersion: number;
  token: string;
  dueAt: Date;
}

export async function claimProactiveQuestion(owner: string, now: Date): Promise<ProactiveQuestionClaim | null> {
  const token = randomUUID();
  const state = await ProactiveQuestionState.findOneAndUpdate({
    owner,
    automaticEnabled: true,
    $expr: { $gt: ['$changedVersion', '$scannedVersion'] },
    dueAt: { $lte: now },
    $and: [
      { $or: [{ lease: null }, { 'lease.expiresAt': { $lte: now } }] },
      { $or: [{ question: null }, { 'question.expiresAt': { $lte: now } }] },
    ],
  }, {
    $set: { lease: { token, expiresAt: new Date(now.getTime() + 120_000) } },
  }, { new: true }).lean();
  if (!state) return null;
  return { owner, epoch: state.epoch, changedVersion: state.changedVersion, token, dueAt: state.dueAt ?? now };
}

export async function completeProactiveQuestion(claim: ProactiveQuestionClaim, question: PreparedQuestion | null, now: Date, outcome = question ? 'ready' : 'no_result'): Promise<boolean> {
  const result = await ProactiveQuestionState.updateOne({
    owner: claim.owner,
    automaticEnabled: true,
    epoch: claim.epoch,
    changedVersion: claim.changedVersion,
    'lease.token': claim.token,
    'lease.expiresAt': { $gt: now },
  }, {
    $set: { scannedVersion: claim.changedVersion, question, failureCount: 0, lastOutcome: outcome },
    ...(question ? { $push: { recentTopics: { $each: [
      { topicKey: question.topicKey, angle: question.angle, publishedAt: now },
    ], $slice: -60 } } } : {}),
    $unset: { lease: 1, dueAt: 1, deferredReason: 1 },
  });
  return result.modifiedCount === 1;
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

export async function visibleQuestion(owner: string) {
  if (await isDiscoveryUserCleaningUp(owner)) return null;
  const question = await readPreparedQuestion(owner, new Date());
  if (!question || await Chat.exists({ userId: owner, questionId: question.id })) return null;
  try {
    const { evidence } = await resolveProactiveQuestionEvidence(owner, question);
    // The slot can be dismissed while checking the source versions.
    const current = await readPreparedQuestion(owner, new Date());
    return current?.id === question.id ? { question, evidence } : null;
  } catch (error) {
    if (!(error instanceof DiscoverySourceError) || error.code === 'read_failed') throw error;
    return null;
  }
}
