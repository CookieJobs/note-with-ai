import { trackProductEventBestEffort } from './productEventService';
import Chat from '../models/Chat';
import { createHash } from 'node:crypto';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import { Note } from '../models/Note';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { claimProactiveQuestion, completeProactiveQuestion, readPreparedQuestion, type ProactiveQuestionClaim } from './proactiveQuestionStore';
import { DiscoverySourceError, readDiscoverySource } from './noteDiscoveryEvidenceService';
import { resolveProactiveQuestionEvidence } from './proactiveQuestionEvidence';
import type { ProactiveQuestionPreparation } from './proactiveQuestionAgent';

async function fingerprint(owner: string) {
  const notes = await Note.find({ userId: owner }).sort({ _id: 1 }).select('_id').cursor();
  const hash = createHash('sha256');
  let hasText = false;
  for await (const note of notes) {
    try {
      const source = await readDiscoverySource(owner, String(note._id));
      hash.update(JSON.stringify([source.noteId, source.title, source.contentText.replace(/\s+/gu, ' ').trim()]));
      hasText = true;
    } catch (error) {
      if (!(error instanceof DiscoverySourceError) || error.code === 'read_failed') throw error;
    }
  }
  return hasText ? hash.digest('hex') : null;
}

/** Reconcile committed text without requiring a client visit or a successful write notification. */
async function reconcile(owner: string, now: Date) {
  await ProactiveQuestionState.updateOne({ owner }, { $setOnInsert: { owner } }, { upsert: true });
  const state = await ProactiveQuestionState.findOne({ owner }).lean();
  if (!state?.automaticEnabled) return;
  const inputHash = await fingerprint(owner);
  if (state.inputHash === inputHash) return;
  await ProactiveQuestionState.updateOne({ owner, automaticEnabled: true, epoch: state.epoch, changedVersion: state.changedVersion }, {
    $set: { inputHash, failureCount: 0, ...(inputHash ? { dueAt: new Date(now.getTime() + 120_000) } : {}) },
    $inc: { changedVersion: 1 },
    $unset: { deferredReason: 1, ...(!inputHash ? { dueAt: 1, question: 1 } : {}) },
  });
}

export class ProactiveQuestionDeferred extends Error {
  constructor(readonly retryAt: Date, readonly reason: 'provider_unavailable' | 'daily_limit' | 'budget_exhausted' | 'billing_changed') { super('proactive_question_deferred'); }
}

type Prepare = (owner: string, now: Date, claim: ProactiveQuestionClaim) => Promise<ProactiveQuestionPreparation>;
export type ProactiveQuestionPublication = { outcome: 'ready' | 'no_result' | 'suppressed'; reason?: string };

/** One independently authorized account. The supplied adapter owns model billing and dispatch recovery. */
export async function prepareForAccount(owner: string, options: {
  now: () => Date;
  eligible: () => Promise<boolean>;
  prepare: Prepare;
  onPublication?: (publication: ProactiveQuestionPublication) => void;
}) {
  const eligible = async () => !(await isDiscoveryUserCleaningUp(owner)) && await options.eligible();
  if (!(await eligible())) return false;
  await reconcile(owner, options.now());
  const now = options.now();
  await ProactiveQuestionState.updateOne({ owner, 'question.expiresAt': { $lte: now } }, { $unset: { question: 1 } });
  const current = await readPreparedQuestion(owner, now);
  if (current && await Chat.exists({ userId: owner, questionId: current.id })) {
    await ProactiveQuestionState.updateOne({ owner, 'question.id': current.id }, {
      $unset: { question: 1 }, $inc: { changedVersion: 1 },
      $set: { dueAt: new Date(now.getTime() + 120_000) },
    });
    return false;
  }
  if (current) {
    try {
      await resolveProactiveQuestionEvidence(owner, current);
      return false;
    } catch (error) {
      if (!(error instanceof DiscoverySourceError) || error.code === 'read_failed') throw error;
      await ProactiveQuestionState.updateOne({ owner, 'question.id': current.id }, { $unset: { question: 1 } });
    }
  }
  const claim = await claimProactiveQuestion(owner, now);
  if (!claim || !(await eligible())) return false;
  let result: ProactiveQuestionPreparation;
  try {
    result = await options.prepare(owner, now, claim);
  } catch (error) {
    const filter = { owner, 'lease.token': claim.token, changedVersion: claim.changedVersion, epoch: claim.epoch };
    if (error instanceof ProactiveQuestionDeferred) {
      await ProactiveQuestionState.updateOne(filter, { $unset: { lease: 1 }, $set: { dueAt: error.retryAt, deferredReason: error.reason } });
    } else {
      const state = await ProactiveQuestionState.findOne(filter).select('failureCount').lean();
      if (state) {
        const failures = (state.failureCount ?? 0) + 1;
        if (failures > 3) await completeProactiveQuestion(claim, null, options.now(), 'failed');
        else {
          const minutes = [1, 5, 30][failures - 1];
          await ProactiveQuestionState.updateOne(filter, {
            $set: { failureCount: failures, dueAt: new Date(options.now().getTime() + minutes * 60_000) },
            $unset: { lease: 1, deferredReason: 1 },
          });
        }
      }
    }
    return false;
  }
  await reconcile(owner, options.now());
  if (!(await eligible())) return false;
  let { question } = result;
  let suppressionReason: string | undefined;
  if (question) {
    await resolveProactiveQuestionEvidence(owner, question);
    const { topicKey, angle } = question;
    const state = await ProactiveQuestionState.findOne({ owner }).lean();
    const recentlyAsked = state?.recentTopics.some(item => item.topicKey === topicKey && item.angle === angle
      && item.publishedAt && now.getTime() - item.publishedAt.getTime() < 30 * 86_400_000);
    const blocked = state?.feedback.some(item => !item.revokedAt && item.topicKey === topicKey
      && (item.action === 'resolved' || (item.angle === angle
        && (item.action === 'incorrect' || (item.createdAt && now.getTime() - item.createdAt.getTime() < 30 * 86_400_000)))));
    if (blocked) suppressionReason = 'prior_feedback';
    else if (recentlyAsked) suppressionReason = 'recent_duplicate';
    else if (await Chat.exists({
      userId: owner, sourceMode: 'proactive_question', questionTopicKey: question.topicKey, questionAngle: question.angle,
    })) suppressionReason = 'already_answered';
    if (suppressionReason) question = null;
  }
  const committed = await completeProactiveQuestion(claim, question, options.now());
  if (committed) {
    const publication: ProactiveQuestionPublication = {
      outcome: question ? 'ready' : suppressionReason ? 'suppressed' : 'no_result',
      reason: suppressionReason ?? ('reason' in result ? result.reason : undefined),
    };
    options.onPublication?.(publication);
    trackProductEventBestEffort({ userId: owner, name: 'proactive_question_prepared', source: 'server',
      properties: { outcome: publication.outcome, ...(publication.reason ? { reason: publication.reason } : {}),
        queueMs: Math.max(0, now.getTime() - claim.dueAt.getTime()) } });
  }
  return committed;
}
