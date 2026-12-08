import { trackProductEventBestEffort } from './productEventService';
import { config } from '../config';
import Chat from '../models/Chat';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { browsableLegacyQuestion, claimProactiveQuestion, completeProactiveQuestion, normalizeProactiveQuestionTopic,
  PROACTIVE_QUESTION_CAPACITY, PROACTIVE_QUESTION_DEBOUNCE_MS, questionInventoryFence, readQuestionInventory,
  validateQuestionInventory, writeQuestionInventory, type ProactiveQuestionClaim } from './proactiveQuestionStore';
import { resolveProactiveQuestionEvidence } from './proactiveQuestionEvidence';
import type { ProactiveQuestionPreparation } from './proactiveQuestionAgent';

import { reconcileProactiveQuestionInput } from './proactiveQuestionScheduling';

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
  await reconcileProactiveQuestionInput(owner, options.now());
  const now = options.now();
  const state = await readQuestionInventory(owner);
  if (!state) return false;
  const ready = (await validateQuestionInventory(owner, state, now)).map(item => item.question);
  const retainedIds = [state.question?.id, ...(state.preparedQuestions ?? []).map(question => question.id)].filter(Boolean);
  const legacy = browsableLegacyQuestion(state, now);
  const inventoryChanged = !!state.spareQuestion || !!legacy || state.question?.id !== ready[0]?.id || retainedIds.length !== ready.length
    || ready.some((question, index) => question.id !== retainedIds[index]);
  const initialize = !state.preparedQuestions && !!state.inputHash && (!!state.dueAt || ready.length > 0);
  const schedule = !!state.inputHash && !state.dueAt && ready.length < PROACTIVE_QUESTION_CAPACITY && (initialize || inventoryChanged);
  if (initialize || inventoryChanged) {
    const updated = await ProactiveQuestionState.updateOne({
      owner, ...questionInventoryFence(state), dueAt: state.dueAt ?? null,
    }, {
      $inc: { questionSetVersion: 1, ...(schedule ? { changedVersion: 1 } : {}) },
      $set: { ...writeQuestionInventory(ready),
        ...(schedule ? { dueAt: new Date(now.getTime() + PROACTIVE_QUESTION_DEBOUNCE_MS) } : {}),
        ...(legacy && state.replacement ? { 'replacement.browse': false } : {}),
      },
      $unset: { spareQuestion: 1, ...(inventoryChanged ? { refillForQuestionId: 1 } : {}) },
    });
    if (!updated.modifiedCount || schedule) return false;
  }
  if (ready.length >= PROACTIVE_QUESTION_CAPACITY) return false;
  const claim = await claimProactiveQuestion(owner, now);
  if (!claim || !(await eligible())) return false;
  let result: ProactiveQuestionPreparation;
  try {
    result = await options.prepare(owner, now, claim);
  } catch (error) {
    const filter = { owner, 'lease.token': claim.token, changedVersion: claim.changedVersion,
      epoch: claim.epoch, questionSetVersion: claim.questionSetVersion };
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
  await reconcileProactiveQuestionInput(owner, options.now());
  if (!(await eligible())) return false;
  let { question } = result;
  let suppressionReason: string | undefined;
  if (question) {
    await resolveProactiveQuestionEvidence(owner, question);
    const { topicKey, angle } = question;
    const state = await ProactiveQuestionState.findOne({ owner }).select('question.topicKey preparedQuestions.topicKey recentTopics feedback').lean();
    const preparedTopics = [state?.question?.topicKey, ...(state?.preparedQuestions ?? []).map(item => item.topicKey)];
    const recentlyAsked = state?.recentTopics.some(item => item.topicKey === topicKey && item.angle === angle
      && item.publishedAt && now.getTime() - item.publishedAt.getTime() < 30 * 86_400_000);
    const blocked = state?.feedback.some(item => {
      if (item.revokedAt || item.topicKey !== topicKey) return false;
      const recent = item.createdAt && now.getTime() - item.createdAt.getTime() < 30 * 86_400_000;
      return item.action === 'resolved' || (item.action === 'replace' ? recent
        : item.angle === angle && (item.action === 'incorrect' || recent));
    });
    if (preparedTopics.some(topic => topic && normalizeProactiveQuestionTopic(topic) === normalizeProactiveQuestionTopic(topicKey))) {
      suppressionReason = 'recent_duplicate';
    } else if (blocked) suppressionReason = 'prior_feedback';
    else if (recentlyAsked) suppressionReason = 'recent_duplicate';
    else if (await Chat.exists({
      userId: owner, sourceMode: 'proactive_question', questionTopicKey: question.topicKey, questionAngle: question.angle,
    })) suppressionReason = 'already_answered';
    if (suppressionReason) question = null;
  }
  const finishedAt = options.now();
  // Give an empty spare one more pass over different material. The recorded
  // current question ID prevents an unchanged archive from running indefinitely.
  const retryArchive = !question && config.AGENT_USAGE_LIMITS_DISABLED && claim.canRetryArchive
    && result.archiveCursor && result.archiveCursor !== claim.archiveCursor;
  const refill = question && claim.preparedCount + 1 < PROACTIVE_QUESTION_CAPACITY;
  const committed = await completeProactiveQuestion(claim, question, finishedAt, undefined, {
    archiveCursor: result.archiveCursor,
    ...(retryArchive || refill ? { retryAt: new Date(finishedAt.getTime() + (refill ? PROACTIVE_QUESTION_DEBOUNCE_MS : 30_000)) } : {}),
  });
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
