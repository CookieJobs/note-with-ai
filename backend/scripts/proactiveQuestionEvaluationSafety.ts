import { EvaluationSafetyError, assertEvaluationBatchSafe, evaluationPreflight, type EvaluationLedger } from './noteContinuationEvaluationSafety';
import type { ProactiveQuestionEvaluationCase } from '../tests/fixtures/proactiveQuestion/cases';

export const PROACTIVE_EVALUATION_URI = 'mongodb://127.0.0.1:27028/nwai_discovery_test_proactive_live_evaluation';

export function proactiveEvaluationPreflight(env: NodeJS.ProcessEnv) {
  const { maxMicros, metadata } = evaluationPreflight(env, {
    prefix: 'PROACTIVE_QUESTION_EVAL', databaseVariable: 'PROACTIVE_QUESTION_EVAL_MONGO_URI', uri: PROACTIVE_EVALUATION_URI,
  });
  if (env.PROACTIVE_QUESTION_ENABLED !== 'true') throw new EvaluationSafetyError('EVAL_PROACTIVE_ENABLE_REQUIRED');
  if (env.AGENT_USAGE_LIMITS_DISABLED === 'true') throw new EvaluationSafetyError('EVAL_LIMIT_BYPASS_FORBIDDEN');
  // The proactive runtime permits 24,000 total input tokens and up to 3 × 1,300 output tokens.
  // Three ceiling adjustments cover reservations rounded separately in the shared ledger.
  const worstCaseMicros = Math.ceil(Number(env.NOTE_DISCOVERY_MODEL_INPUT_CNY_PER_MILLION) * 24_000
    + Number(env.NOTE_DISCOVERY_MODEL_OUTPUT_CNY_PER_MILLION) * 3_900) + 3;
  if (worstCaseMicros > maxMicros) throw new EvaluationSafetyError('EVAL_BATCH_CAP_EXCEEDED');
  return {
    maxMicros, worstCaseMicros,
    metadata: { ...metadata, suite: 'proactive_question', maxInputTokens: 24_000, maxOutputTokens: 3_900 },
  };
}

export function summarizeQuestionQuality(item: ProactiveQuestionEvaluationCase, status: string | undefined, hasQuestion: boolean) {
  if (status !== 'completed' && status !== 'no_result') return 'execution_failed';
  if (hasQuestion) return item.expected === 'no_question' ? 'unexpected_outcome' : 'review_required';
  return item.expected === 'question' ? 'unexpected_outcome' : 'expected_no_question';
}

export type ProactiveEvaluationLedger = Omit<EvaluationLedger, 'reservations'> & {
  reservations: Array<EvaluationLedger['reservations'][number] & {
    runId: { toString(): string };
    operationKind?: string;
  }>;
};
type ReviewableRun = {
  _id: { toString(): string };
  status?: string;
  outcomeReason?: string;
  providerDeliveryUnknown?: boolean;
  providerCalls?: readonly { delivery?: string; phase?: string; code?: string; httpStatus?: number; finishedAt?: Date }[];
};

export function assertProactiveEvaluationBatchSafe(
  ledgers: ProactiveEvaluationLedger[], runs: ReviewableRun[], reviewedRunId?: string,
) {
  const delivery = runs.map(run => ({
    providerDeliveryUnknown: run.providerDeliveryUnknown || run.outcomeReason === 'usage_unknown',
  }));
  if (reviewedRunId === undefined) {
    assertEvaluationBatchSafe(ledgers, delivery);
    return;
  }
  const run = runs.find(item => item._id.toString() === reviewedRunId);
  const entries = ledgers.flatMap(row => row.reservations.filter(item => item.runId.toString() === reviewedRunId));
  const [entry] = entries;
  const attempt = run?.providerCalls?.[0];
  if (!/^[a-f0-9]{24}$/.test(reviewedRunId) || run?.status !== 'failed' || run.outcomeReason !== 'provider_failed'
    || run.providerDeliveryUnknown || run.providerCalls?.length !== 1 || attempt?.delivery !== 'response_received'
    || attempt.phase !== 'http' || attempt.code !== 'PROVIDER_HTTP_ERROR' || attempt.httpStatus !== 400 || !attempt.finishedAt
    || entries.length !== 1 || entry.operationKind !== 'proactive_question' || entry.state !== 'settled'
    || entry.delivery !== 'response_received' || entry.outcome !== 'unknown' || entry.reservedMicros <= 0
    || entry.settledMicros !== entry.reservedMicros) {
    throw new EvaluationSafetyError('EVAL_REVIEWED_REJECTION_INVALID');
  }

  // Keep the entire reserved charge in spentTotalMicros and the original ledger as-is.
  // Only this one confirmed reject is excluded from the shared uncertainty check.
  assertEvaluationBatchSafe(ledgers.map(row => ({
    ...row, reservations: row.reservations.filter(item => item !== entry),
  })), delivery);
  return { runId: reviewedRunId, settledMicros: entry.settledMicros };
}
