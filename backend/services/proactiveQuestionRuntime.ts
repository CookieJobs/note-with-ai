import { getNoteDiscoveryRuntime } from './noteDiscoveryEnvironment';
import { config } from '../config';
import { getProactiveQuestionRollout, hasProactiveQuestionAccess } from './proactiveQuestionRollout';
import { ProactiveQuestionRun } from '../models/NoteDiscoveryRun';
import NoteDiscoveryPreference from '../models/NoteDiscoveryPreference';
import { PROACTIVE_QUESTION_LEASE_MS } from './proactiveQuestionStore';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import { DEFAULT_DISCOVERY_TIME_ZONE } from '../types/noteDiscovery';
import { discoveryLocalDate } from './noteDiscoveryScheduleService';
import { discoveryCostMicros, noteDiscoveryBudgetService, type UsageResult } from './noteDiscoveryBudgetService';
import { getRuntimeProactiveQuestionProvider } from './noteDiscoveryProvider';
import { prepareForAccount, ProactiveQuestionDeferred, type ProactiveQuestionPublication } from './proactiveQuestionWorker';
import { prepareProactiveQuestion, PROACTIVE_QUESTION_MAX_INPUT_TOKENS } from './proactiveQuestionAgent';
import { AiUsageService, aiUsageService } from './aiUsageService';
import { DiscoverySourceError } from './noteDiscoveryEvidenceService';
import type { ProactiveProviderCall } from '../types/noteDiscovery';
import { logger } from '../utils/logger';

import { claimProactiveQuestionProbe, claimProactiveQuestionProbeBatch } from './proactiveQuestionScheduling';
import { recoverLegacyProactiveQuestionReservations } from './proactiveQuestionAccounting';

const ACCOUNT_BATCH_SIZE = 8;
const ACCOUNT_CONCURRENCY = 3;
const technicalRejections = new Set(['context_limit', 'tool_limit', 'invalid_response', 'unread_evidence', 'unchecked_search']);

function nextLocalDay(now: Date, zone: string) {
  const today = discoveryLocalDate(now, zone);
  let lower = now.getTime();
  let upper = lower + 48 * 3_600_000;
  while (upper - lower > 1) {
    const middle = Math.floor((upper + lower) / 2);
    if (discoveryLocalDate(new Date(middle), zone) === today) lower = middle;
    else upper = middle;
  }
  return new Date(upper);
}

export async function tickProactiveQuestions(signal: AbortSignal) {
  const now = new Date();
  // Reclaim expired accounting even when generation is temporarily off.
  const expired = await ProactiveQuestionRun.find({ status: 'running', leaseUntil: { $lte: now } })
    .select('_id').sort({ leaseUntil: 1 }).limit(10).lean();
  for (const run of expired) {
    const expiredRun = { _id: run._id, status: 'running', leaseUntil: { $lte: now } };
    const fenced = await ProactiveQuestionRun.updateOne(expiredRun, { $set: { cleanupRequested: true } });
    if (!fenced.matchedCount) continue;
    await noteDiscoveryBudgetService.recoverCleanupOperation('proactive_question', String(run._id), false);
    await ProactiveQuestionRun.updateOne(expiredRun, {
      $set: { status: 'failed', finishedAt: now, outcomeReason: 'expired_lease' }, $unset: { cleanupRequested: 1 },
    });
  }
  if (signal.aborted) return;
  await recoverLegacyProactiveQuestionReservations(signal).catch(() => {
    logger.warn('主动提问历史预算回收失败，等待下一轮重试');
  });
  const rollout = await getProactiveQuestionRollout();
  if (!rollout.enabled || signal.aborted) return;
  const accounts = await claimProactiveQuestionProbeBatch(ACCOUNT_BATCH_SIZE);
  let failure: unknown;
  for (let offset = 0; offset < accounts.length && !signal.aborted; offset += ACCOUNT_CONCURRENCY) {
    const results = await Promise.allSettled(accounts.slice(offset, offset + ACCOUNT_CONCURRENCY).map(async owner => {
      if (!await claimProactiveQuestionProbe(owner, now)) return;
      await runProactiveQuestionForAccount(owner, signal, { rolloutRevision: rollout.revision });
    }));
    failure ??= results.find((result): result is PromiseRejectedResult => result.status === 'rejected')?.reason;
  }
  if (failure) throw failure;
}

export async function runProactiveQuestionForAccount(owner: string, signal: AbortSignal, options: {
  rolloutRevision?: number;
  getProvider?: typeof getRuntimeProactiveQuestionProvider;
} = {}) {
  const expectedRevision = options.rolloutRevision ?? (await getProactiveQuestionRollout()).revision;
  const eligible = async () => {
    if (signal.aborted) return false;
    const current = await getProactiveQuestionRollout();
    return current.enabled && current.revision === expectedRevision && await hasProactiveQuestionAccess(owner);
  };
  let awaitingPublication: { id: string; leaseToken: string } | undefined;
  let publication: ProactiveQuestionPublication | undefined;
  let publicationFailed = false;
  let stopRenewal = async () => {};
  let lostLease: AbortSignal | undefined;
  const preparation = prepareForAccount(owner, { eligible: async () => !lostLease?.aborted && await eligible(), now: () => new Date(),
    onPublication: result => { publication = result; }, prepare: async (_owner, now, claim) => {
    const limitsEnabled = !config.AGENT_USAGE_LIMITS_DISABLED;
    const runtime = limitsEnabled ? await getNoteDiscoveryRuntime() : undefined;
    const provider = await (options.getProvider ?? getRuntimeProactiveQuestionProvider)();
    const state = await ProactiveQuestionState.findOne({ owner }).lean();
    if (!provider) throw new ProactiveQuestionDeferred(new Date(Date.now() + 60_000), 'provider_unavailable');
    if (!state?.automaticEnabled || state.lease?.token !== claim.token) throw new Error('proactive_question_unavailable');
    const preference = limitsEnabled ? await NoteDiscoveryPreference.findOne({ userId: owner }).select('timeZone').lean() : null;
    const zone = preference?.timeZone ?? DEFAULT_DISCOVERY_TIME_ZONE;
    const assertBillingCurrent = async () => {
      if (!runtime) return;
      const current = await getNoteDiscoveryRuntime();
      if (!current.runnable || current.billingRevision !== runtime.billingRevision) {
        throw new ProactiveQuestionDeferred(nextLocalDay(new Date(), zone), 'billing_changed');
      }
    };
    const day = discoveryLocalDate(new Date(), zone);
    const lease = state.lease;
    const fence = { userId: owner, leaseToken: lease.token, generation: 1 };
    const run = await ProactiveQuestionRun.create({
      userId: owner, idempotencyKey: limitsEnabled ? day : `claim:${claim.token}`, status: 'running', generation: 1,
      leaseToken: lease.token, leaseUntil: lease.expiresAt, watermark: { changedAt: now }, startedAt: new Date(),
    }).catch(error => {
      if ((error as { code?: number }).code !== 11000) throw error;
      return null;
    });
    if (!run) {
      if (!limitsEnabled) throw new Error('proactive_question_run_in_progress');
      throw new ProactiveQuestionDeferred(nextLocalDay(new Date(), zone), 'daily_limit');
    }
    const runFence = { ...fence, runId: String(run._id) };
    const runFilter = { _id: run._id, leaseToken: lease.token, status: 'running', cleanupRequested: { $ne: true } };
    const stateFilter = { owner, automaticEnabled: true, epoch: claim.epoch, changedVersion: claim.changedVersion,
      'lease.token': claim.token, 'question.id': claim.currentQuestionId, questionSetVersion: claim.questionSetVersion };
    let leaseUntil = lease.expiresAt;
    const leaseLost = new AbortController();
    lostLease = leaseLost.signal;
    let renewing: Promise<void> | undefined;
    const renew = async () => {
      try {
        const renewedAt = new Date();
        const next = new Date(renewedAt.getTime() + PROACTIVE_QUESTION_LEASE_MS);
        if (!await eligible()) { leaseLost.abort(); return; }
        const operation = await ProactiveQuestionRun.updateOne({ ...runFilter, leaseUntil: { $gt: renewedAt } }, { $set: { leaseUntil: next } });
        if (!operation.matchedCount) { leaseLost.abort(); return; }
        const slot = await ProactiveQuestionState.updateOne({ ...stateFilter, 'lease.expiresAt': { $gt: renewedAt } },
          { $set: { 'lease.expiresAt': next } });
        if (slot.matchedCount) leaseUntil = next;
        else leaseLost.abort();
      } catch {
        leaseLost.abort();
      }
    };
    const heartbeat = setInterval(() => {
      if (!renewing && !leaseLost.signal.aborted) renewing = renew().finally(() => { renewing = undefined; });
    }, 30_000);
    heartbeat.unref();
    stopRenewal = async () => { clearInterval(heartbeat); await renewing; };
    const active = async () => !leaseLost.signal.aborted && await eligible() && !await isDiscoveryUserCleaningUp(owner)
      && !!await ProactiveQuestionState.exists({
        ...stateFilter, 'lease.expiresAt': { $gt: new Date() },
      });
    let uncertain = false;
    let sent = false;
    let providerAttempts = 0;
    let totalInput = 0;
    let outcomeReason: string | undefined;
    try {
      const result = await prepareProactiveQuestion(owner, (...args) => {
        const request = provider.prepare(...args);
        return {
          ...request,
          send: async agentSignal => {
            const abort = AbortSignal.any([signal, agentSignal, leaseLost.signal]);
            totalInput += request.maxInputTokens;
            if ((limitsEnabled && totalInput > PROACTIVE_QUESTION_MAX_INPUT_TOKENS)
              || abort.aborted || !await active()) throw new Error('proactive_question_run_cancelled');
            await assertBillingCurrent();
            const reservation = limitsEnabled ? await noteDiscoveryBudgetService.reserve(String(run._id), owner, 1, {
              provider: 'deepseek', model: provider.model,
              inputCnyPerMillion: provider.inputCnyPerMillion, outputCnyPerMillion: provider.outputCnyPerMillion,
              maxInputTokens: request.maxInputTokens, maxOutputTokens: args[1],
            }, { signal: abort, deadline: leaseUntil }, 'proactive_question') : null;
            if (limitsEnabled && !reservation) {
              await assertBillingCurrent();
              const tomorrowUtc = new Date();
              tomorrowUtc.setUTCHours(24, 0, 0, 0);
              throw new ProactiveQuestionDeferred(tomorrowUtc, 'budget_exhausted');
            }
            let delivery: 'not_sent' | 'delivery_unknown' | 'response_received' = 'not_sent';
            let usage: UsageResult = { kind: 'unknown', reason: 'unverified_usage' };
            try {
              await assertBillingCurrent();
              if (!await active() || abort.aborted
                  || (reservation && !await noteDiscoveryBudgetService.isDispatchableReservation(runFence, reservation.id))) {
                throw new Error('proactive_question_run_cancelled');
              }
              const context = AiUsageService.newContext('proactive_question', owner);
              const call: ProactiveProviderCall = {
                attempt: ++providerAttempts, requestId: context.requestId, model: provider.model, startedAt: new Date(),
              };
              // Persist the attempt before dispatch so a killed worker still leaves an identifiable request.
              const recorded = await ProactiveQuestionRun.updateOne(runFilter, { $push: { providerCalls: call } });
              if (!recorded.matchedCount || !await active() || abort.aborted) throw new Error('proactive_question_run_cancelled');
              await assertBillingCurrent();
              const recorder = aiUsageService.createStreamingRecorder(context, {
                provider: 'deepseek', model: provider.model,
                inputPriceCnyPerMillion: provider.inputCnyPerMillion === undefined ? undefined : Number(provider.inputCnyPerMillion),
                outputPriceCnyPerMillion: provider.outputCnyPerMillion === undefined ? undefined : Number(provider.outputCnyPerMillion),
              });
              delivery = 'delivery_unknown';
              sent = true;
              const sentAt = performance.now();
              const result = await request.send(abort).catch(() => ({
                delivery: 'delivery_unknown',
                diagnostic: { phase: 'dispatch', code: 'UNEXPECTED_DISPATCH_ERROR' },
              } as const)).finally(() => {
                call.finishedAt = new Date();
                call.durationMs = Math.round(performance.now() - sentAt);
              });
              delivery = result.delivery;
              call.delivery = delivery;
              if (result.delivery === 'response_received') {
                call.response = result.response;
                call.httpStatus = result.httpStatus ?? 200;
                if (call.httpStatus !== 200) {
                  call.phase = 'http';
                  call.code = 'PROVIDER_HTTP_ERROR';
                } else if (result.response === 'error' || result.response === 'length') {
                  call.phase = 'response';
                  call.code = result.diagnostic?.code ?? (result.response === 'length' ? 'PROVIDER_OUTPUT_LIMIT' : 'PROVIDER_RESPONSE_INVALID');
                }
              } else {
                call.phase = result.diagnostic?.phase ?? 'transport';
                call.code = result.diagnostic?.code ?? 'UNCLASSIFIED_TRANSPORT_ERROR';
              }
              const warn = (event: string) => logger.warn(JSON.stringify({ event, runId: runFence.runId, ...call }));
              if (call.code) warn('proactive_question_provider_request_failed');
              await ProactiveQuestionRun.updateOne({
                ...runFilter, 'providerCalls.requestId': context.requestId,
              }, { $set: { 'providerCalls.$': call } }).then(update => {
                if (!update.matchedCount) warn('proactive_question_diagnostic_write_missed');
              }).catch(() => warn('proactive_question_diagnostic_write_failed'));
              const tokens = result.delivery === 'response_received' ? result.usage : null;
              if (reservation && tokens) {
                const cost = discoveryCostMicros(provider.inputCnyPerMillion, provider.outputCnyPerMillion, tokens.inputTokens, tokens.outputTokens);
                if (cost !== null) usage = { kind: 'known', inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, costCnyMicros: cost };
              }
              void (result.delivery === 'response_received' && (result.response === 'ok' || result.response === 'tools')
                ? recorder.succeeded(tokens ?? undefined) : recorder.failed({ code: call.code ?? 'PROACTIVE_QUESTION_PROVIDER_FAILED' })).catch(() => {});
              if (reservation && tokens && (tokens.inputTokens > request.maxInputTokens || tokens.outputTokens > args[1])) {
                throw new Error('proactive_question_token_limit_exceeded');
              }
              return result;
            } finally {
              if (reservation) {
                uncertain = true;
                if (delivery === 'not_sent') await noteDiscoveryBudgetService.releaseUnsent(runFence, reservation.id);
                else {
                  await noteDiscoveryBudgetService.settle(reservation.id, 1, usage, delivery);
                  // A lost fence can make settlement a no-op. Keep the run recoverable in that case.
                  if (!await noteDiscoveryBudgetService.settledDelivery(runFence, reservation.id)) {
                    throw new Error('proactive_question_settlement_pending');
                  }
                }
                uncertain = false;
              }
            }
          },
        };
      }, new Date());
      await assertBillingCurrent();
      if ('reason' in result) {
        outcomeReason = result.reason;
        if (technicalRejections.has(result.reason)) throw new Error('proactive_question_preparation_rejected');
      }
      if (!await active()) throw new Error('proactive_question_run_cancelled');
      if (sent) awaitingPublication = { id: runFence.runId, leaseToken: lease.token };
      return result;
    } catch (error) {
      outcomeReason ??= error instanceof ProactiveQuestionDeferred ? error.reason
        : error instanceof DiscoverySourceError ? error.code
        : error instanceof Error && error.message === 'proactive_question_provider_failed' ? 'provider_failed'
        : error instanceof Error && error.message === 'delivery_unknown' ? 'usage_unknown'
        : 'internal_error';
      throw error;
    } finally {
      if (!awaitingPublication) await stopRenewal();
      if (!uncertain && !awaitingPublication) {
        if (!sent) await ProactiveQuestionRun.deleteOne({ _id: run._id, leaseToken: lease.token });
        else await ProactiveQuestionRun.updateOne(runFilter, {
          $set: { status: 'failed', finishedAt: new Date(), ...(outcomeReason ? { outcomeReason } : {}) },
        });
      }
    }
  } });
  try {
    return await preparation;
  } catch (error) {
    publicationFailed = true;
    throw error;
  } finally {
    await stopRenewal();
    if (awaitingPublication) {
      const { id, leaseToken } = awaitingPublication;
      const status = publicationFailed ? 'failed' : publication?.outcome === 'ready' ? 'completed'
        : publication ? 'no_result' : 'cancelled';
      const outcomeReason = publicationFailed ? 'publication_failed' : publication ? publication.reason : 'publication_stale';
      await ProactiveQuestionRun.updateOne({ _id: id, leaseToken, status: 'running', cleanupRequested: { $ne: true } }, {
        $set: { status, finishedAt: new Date(), ...(outcomeReason ? { outcomeReason } : {}) },
      });
    }
  }
}
