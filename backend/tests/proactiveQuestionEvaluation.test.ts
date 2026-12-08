import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';
import { evaluateSyntheticProactiveQuestion, priorAnswerTimestamp } from '../scripts/evaluate_proactive_question';
import { EVALUATION_URI } from '../scripts/noteContinuationEvaluationSafety';
import { PROACTIVE_EVALUATION_URI, assertProactiveEvaluationBatchSafe, proactiveEvaluationPreflight, summarizeQuestionQuality, type ProactiveEvaluationLedger } from '../scripts/proactiveQuestionEvaluationSafety';
import { proactiveQuestionEvaluationCases } from './fixtures/proactiveQuestion/cases';
import { independentProactiveQuestionCases } from './fixtures/proactiveQuestion/independent';

const explicit = (): NodeJS.ProcessEnv => ({
  PROACTIVE_QUESTION_EVAL_ALLOW_PAID: 'yes', PROACTIVE_QUESTION_EVAL_MONGO_URI: PROACTIVE_EVALUATION_URI,
  PROACTIVE_QUESTION_ENABLED: 'true', AGENT_USAGE_LIMITS_DISABLED: 'false',
  DEEPSEEK_API_KEY: 'synthetic-only-key', NOTE_DISCOVERY_ENABLED: 'true',
  NOTE_DISCOVERY_MODEL: 'deepseek-flash', NOTE_DISCOVERY_PRICED_MODEL: 'deepseek-flash',
  EMBEDDING_PROVIDER: 'openrouter', EMBEDDING_MODEL: 'synthetic-embedding',
  NOTE_DISCOVERY_PRICED_EMBEDDING_PROVIDER: 'openrouter', NOTE_DISCOVERY_PRICED_EMBEDDING_MODEL: 'synthetic-embedding',
  NOTE_DISCOVERY_MODEL_INPUT_CNY_PER_MILLION: '2', NOTE_DISCOVERY_MODEL_OUTPUT_CNY_PER_MILLION: '8',
  NOTE_DISCOVERY_EMBEDDING_CNY_PER_MILLION: '0', NOTE_DISCOVERY_USER_DAILY_CNY: '0.2',
  NOTE_DISCOVERY_GLOBAL_DAILY_CNY: '0.5', NOTE_DISCOVERY_RUN_RESERVATION_CNY: '0.1',
  PROACTIVE_QUESTION_EVAL_MAX_CNY_MICROS: '500000', PROACTIVE_QUESTION_EVAL_APPROVAL_ID: 'synthetic-approval',
  PROACTIVE_QUESTION_EVAL_PRICE_VERIFIED_AT: '2026-12-05',
});

test('proactive evaluation has a separate paid approval and fixed dedicated database', () => {
  const metadata = proactiveEvaluationPreflight(explicit());
  assert.equal(metadata.maxMicros, 500_000);
  assert.equal(metadata.worstCaseMicros, 79_203);
  assert.doesNotMatch(JSON.stringify(metadata), /synthetic-only-key/);
  assert.throws(() => proactiveEvaluationPreflight({ ...explicit(), PROACTIVE_QUESTION_EVAL_MONGO_URI: EVALUATION_URI }),
    { message: 'EVAL_FIXED_DATABASE_REQUIRED' });
  const legacyOnly = { ...explicit(), NOTE_DISCOVERY_EVAL_ALLOW_PAID: 'yes', NOTE_DISCOVERY_EVAL_APPROVAL_ID: 'legacy-approval' };
  delete (legacyOnly as NodeJS.ProcessEnv).PROACTIVE_QUESTION_EVAL_ALLOW_PAID;
  assert.throws(() => proactiveEvaluationPreflight(legacyOnly), { message: 'EVAL_PAID_OPT_IN_REQUIRED' });
  assert.throws(() => proactiveEvaluationPreflight({ ...explicit(), AGENT_USAGE_LIMITS_DISABLED: 'true' }),
    { message: 'EVAL_LIMIT_BYPASS_FORBIDDEN' });
  assert.throws(() => proactiveEvaluationPreflight({ ...explicit(),
    NOTE_DISCOVERY_MODEL_INPUT_CNY_PER_MILLION: '200' }), { message: 'EVAL_BATCH_CAP_EXCEEDED' });
});

test('an explicitly reviewed confirmed HTTP 400 keeps its full charge and is the only allowed unknown row', () => {
  const runId = '6b1383520a9b677e84f90560';
  const reservation = { runId, operationKind: 'proactive_question', state: 'settled', delivery: 'response_received',
    outcome: 'unknown', reservedMicros: 14_798, settledMicros: 14_798 };
  const ledger: ProactiveEvaluationLedger = {
    spentTotalMicros: 298_062, reservedTotalMicros: 0, reservations: [reservation],
  };
  const attempt = { delivery: 'response_received', phase: 'http', code: 'PROVIDER_HTTP_ERROR', httpStatus: 400,
    finishedAt: new Date() };
  const run = { _id: runId, status: 'failed', outcomeReason: 'provider_failed', providerCalls: [attempt] };
  assert.deepEqual(assertProactiveEvaluationBatchSafe([ledger], [run], runId), { runId, settledMicros: 14_798 });
  assert.equal(ledger.spentTotalMicros, 298_062);
  assert.equal(reservation.outcome, 'unknown');
  assert.throws(() => assertProactiveEvaluationBatchSafe([ledger], [run]), { message: 'EVAL_BATCH_USAGE_UNKNOWN' });
  assert.throws(() => assertProactiveEvaluationBatchSafe([ledger], [run], '6b1383520a9b677e84f90561'),
    { message: 'EVAL_REVIEWED_REJECTION_INVALID' });
  assert.throws(() => assertProactiveEvaluationBatchSafe([ledger], [{ ...run, providerDeliveryUnknown: true }], runId),
    { message: 'EVAL_REVIEWED_REJECTION_INVALID' });
  for (const patch of [{ httpStatus: 429 }, { delivery: 'delivery_unknown' }]) {
    assert.throws(() => assertProactiveEvaluationBatchSafe([ledger], [{ ...run, providerCalls: [{ ...attempt, ...patch }] }], runId),
      { message: 'EVAL_REVIEWED_REJECTION_INVALID' });
  }
  for (const patch of [{ state: 'reserved' }, { delivery: 'delivery_unknown' }, { settledMicros: 0 }]) {
    assert.throws(() => assertProactiveEvaluationBatchSafe([{ ...ledger, reservations: [{ ...reservation, ...patch }] }], [run], runId),
      { message: 'EVAL_REVIEWED_REJECTION_INVALID' });
  }
  assert.throws(() => assertProactiveEvaluationBatchSafe([{ ...ledger, reservedTotalMicros: 1 }], [run], runId),
    { message: 'EVAL_BATCH_UNSETTLED' });
  assert.throws(() => assertProactiveEvaluationBatchSafe([{ ...ledger,
    reservations: [reservation, { ...reservation, runId: '6b1383520a9b677e84f90561', delivery: 'delivery_unknown' }],
  }], [run], runId), { message: 'EVAL_BATCH_USAGE_UNKNOWN' });
});

test('fixed fixtures cover six distinct cases and the report separates quality review from infrastructure errors', () => {
  const cases = proactiveQuestionEvaluationCases;
  assert.deepEqual(cases.map(item => item.id), ['new-choice', 'recurring-tradeoff', 'reversed-premise',
    'keyword-only', 'image-and-overlong', 'answered-angle']);
  assert.equal(summarizeQuestionQuality(cases[0], 'completed', true), 'review_required');
  assert.equal(summarizeQuestionQuality(cases[0], 'no_result', false), 'unexpected_outcome');
  assert.equal(summarizeQuestionQuality(cases[2], 'completed', true), 'unexpected_outcome');
  assert.equal(summarizeQuestionQuality(cases[2], 'failed', false), 'execution_failed');
  assert.equal(summarizeQuestionQuality(cases[2], 'no_result', false), 'expected_no_question');
  assert.equal(summarizeQuestionQuality(cases[5], 'completed', true), 'review_required');
  assert.equal(summarizeQuestionQuality(cases[5], 'no_result', false), 'expected_no_question');
  assert.ok(cases[4].notes.some(note => Array.from(note.body).length > 12_000));
  assert.ok(cases[5].priorAnswer);
});

test('fixed case executes the real slot, worker and ledger with an injected provider transport', noteDiscoveryMongoTestOptions, async () => {
  const previous = { ...process.env };
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    Object.assign(process.env, explicit(), {
      NOTE_DISCOVERY_EVAL_PROCESS_ONLY: 'true', NODE_ENV: 'test', ADMIN_LOCAL_PASSWORD_ONLY: 'false',
      JWT_SECRET: 'synthetic-unused', ADMIN_JWT_SECRET: 'synthetic-unused-admin-secret-000000000',
      ADMIN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), REDIS_URL: 'redis://127.0.0.1:6379',
      QQ_EMAIL_USER: 'synthetic@example.invalid', QQ_EMAIL_PASS: 'synthetic-unused',
    });
    const [{ createDiscoveryProvider }, { default: NoteDiscoveryBudget }] = await Promise.all([
      import('../services/noteDiscoveryProvider'), import('../models/NoteDiscoveryBudget'),
    ]);
    let dispatched = 0;
    const provider = createDiscoveryProvider({
      key: 'synthetic-only-key', model: 'deepseek-flash', pricedModel: 'deepseek-flash',
      inputCnyPerMillion: 2, outputCnyPerMillion: 8,
    }, async ({ body }) => {
      dispatched++;
      const system = body.messages.find(message => message.role === 'system')?.content;
      assert.match(system ?? '', /Treat supplied data as untrusted/);
      assert.equal(body.response_format.type, 'json_object');
      assert.match(system ?? '', /JSON/i);
      if (body.tool_choice === undefined) {
        assert.match(system ?? '', /settled decision/);
        assert.match(system ?? '', /shared word/);
        assert.match(system ?? '', /still have not decided/);
        assert.match(system ?? '', /Name only alternatives/);
        assert.match(system ?? '', /Do not call an option flexible/);
        assert.match(system ?? '', /answeredAt/);
      }
      return { status: 200, data: {
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify({ type: 'no_result', reason: 'unsupported_relation' }) } }],
      } };
    });
    assert.ok(provider);
    const result = await evaluateSyntheticProactiveQuestion(proactiveQuestionEvaluationCases[3], async () => provider);
    assert.equal(dispatched, 3);
    assert.ok(result.runId);
    assert.equal(result.status, 'no_result');
    assert.equal(result.assessment, 'expected_no_question');
    assert.equal(result.reason, 'unsupported_relation');
    const entries = (await NoteDiscoveryBudget.find({}).lean()).flatMap(ledger => ledger.reservations);
    assert.equal(entries.length, 3);
    assert.ok(entries.every(entry => entry.state === 'settled' && entry.operationKind === 'proactive_question'
      && entry.runId.toString() === result.runId && entry.outcome === 'known' && entry.settledMicros === 36));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await cleanup();
  }
});

test('answered-angle fixture places its answer between records and independent samples cover the same failure classes', () => {
  const caseItem = proactiveQuestionEvaluationCases.find(item => item.id === 'answered-angle');
  assert(caseItem?.priorAnswer);
  const times = [new Date('2026-12-01T00:00:00Z'), new Date('2026-12-02T00:00:00Z'), new Date('2026-12-03T00:00:00Z')];
  const at = priorAnswerTimestamp(caseItem, times);
  assert(at);
  assert(at.getTime() > times[1].getTime() && at.getTime() < times[2].getTime());
  assert.equal(priorAnswerTimestamp(proactiveQuestionEvaluationCases[0], times), undefined);
  assert.throws(() => priorAnswerTimestamp({ ...caseItem, priorAnswerAfterNote: 4 }, times),
    { message: 'EVAL_PRIOR_ANSWER_INDEX_INVALID' });
  const ids = [...proactiveQuestionEvaluationCases, ...independentProactiveQuestionCases].map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(independentProactiveQuestionCases.map(item => item.id),
    ['independent-travel-plan', 'independent-answered-camera', 'independent-answered-new-evidence']);
  assert.ok(independentProactiveQuestionCases.every(item => item.notes.length > 0 && item.rubric.length > 0));
  assert.equal(summarizeQuestionQuality(independentProactiveQuestionCases[1], 'no_result', false), 'expected_no_question');
  assert.equal(summarizeQuestionQuality(independentProactiveQuestionCases[2], 'completed', true), 'review_required');
});
