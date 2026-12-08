/** Evaluate one fixed synthetic case through the normal proactive-question runtime. */
import { assertEvaluationBinding, EvaluationSafetyError, evaluationSettlementSummary } from './noteContinuationEvaluationSafety';
import { PROACTIVE_EVALUATION_URI, assertProactiveEvaluationBatchSafe, proactiveEvaluationPreflight,
  summarizeQuestionQuality, type ProactiveEvaluationLedger } from './proactiveQuestionEvaluationSafety';
import { proactiveQuestionEvaluationCases, type ProactiveQuestionEvaluationCase } from '../tests/fixtures/proactiveQuestion/cases';
import { independentProactiveQuestionCases } from '../tests/fixtures/proactiveQuestion/independent';
import type { getRuntimeDiscoveryProvider } from '../services/noteDiscoveryProvider';

/** Place the prior answer between the fixture notes when the sample declares a chronology point. */
export function priorAnswerTimestamp(item: ProactiveQuestionEvaluationCase, noteCreatedAt: readonly Date[]): Date | undefined {
  if (!item.priorAnswer) return undefined;
  const after = item.priorAnswerAfterNote;
  if (after === undefined) return new Date();
  if (!Number.isInteger(after) || after < 0 || after > noteCreatedAt.length || noteCreatedAt.length === 0) {
    throw new EvaluationSafetyError('EVAL_PRIOR_ANSWER_INDEX_INVALID');
  }
  const next = noteCreatedAt[after];
  if (!next) return undefined;
  const previous = noteCreatedAt[after - 1];
  if (!previous) return new Date(next.getTime() - 12 * 3_600_000);
  return new Date(Math.floor((previous.getTime() + next.getTime()) / 2));
}

export async function evaluateSyntheticProactiveQuestion(
  item: ProactiveQuestionEvaluationCase,
  getProvider?: typeof getRuntimeDiscoveryProvider,
) {
  const [{ default: mongoose }, { default: User }, { Note }, { default: Chat }, { ProactiveQuestionState },
    { ProactiveQuestionRun }, { runProactiveQuestionForAccount }] = await Promise.all([
    import('mongoose'), import('../models/User'), import('../models/Note'), import('../models/Chat'),
    import('../models/ProactiveQuestionState'), import('../models/NoteDiscoveryRun'), import('../services/proactiveQuestionRuntime'),
  ]);
  const ownerId = new mongoose.Types.ObjectId();
  const owner = ownerId.toHexString();
  await User.collection.insertOne({ _id: ownerId, email: owner + '@evaluation.invalid',
    isActive: true, proactiveQuestionAccess: true });
  const notes = [];
  const noteCreatedAt: Date[] = [];
  const now = Date.now();
  for (const [index, note] of item.notes.entries()) {
    // Keep fixture chronology with distinct dates even when the whole batch is seeded at once.
    const createdAt = new Date(now - (item.notes.length - index) * 86_400_000);
    const saved = await Note.create({ userId: ownerId, title: note.title, content: note.body,
      contentText: note.body, revision: 1, createdAt, updatedAt: createdAt });
    noteCreatedAt.push(createdAt);
    notes.push({ noteId: saved.id, title: note.title });
  }
  if (item.priorAnswer) {
    const { topicKey, angle, question, answer } = item.priorAnswer;
    const answeredAt = priorAnswerTimestamp(item, noteCreatedAt);
    const chat = await Chat.create({ userId: ownerId, sourceMode: 'proactive_question',
      questionId: new mongoose.Types.ObjectId().toHexString(),
      questionTopicKey: topicKey, questionAngle: angle, title: question, messages: [
        { role: 'assistant', content: question }, { role: 'user', content: answer },
      ] });
    if (answeredAt) {
      // The agent reasons about whether newer notes exist after the answer, so this chronology is part of the fixture.
      await Chat.collection.updateOne({ _id: chat._id }, { $set: { createdAt: answeredAt, updatedAt: answeredAt } });
    }
  }

  const signal = AbortSignal.timeout(115_000);
  await runProactiveQuestionForAccount(owner, signal, { getProvider });
  // Advance only this synthetic account's initial debounce, leaving the real claim and billing path intact.
  const due = await ProactiveQuestionState.updateOne({ owner, dueAt: { $gt: new Date() }, 'lease.token': { $exists: false } },
    { $set: { dueAt: new Date(0) } });
  if (!due.matchedCount) throw new EvaluationSafetyError('EVAL_FIXTURE_NOT_SCHEDULED');
  await runProactiveQuestionForAccount(owner, signal, { getProvider });
  const [run, state] = await Promise.all([
    ProactiveQuestionRun.findOne({ userId: ownerId }).select('status outcomeReason providerCalls').lean(),
    ProactiveQuestionState.findOne({ owner }).select('question lastOutcome deferredReason failureCount').lean(),
  ]);
  const question = state?.question;
  return { owner, notes, runId: run?._id.toString(), status: run?.status, reason: run?.outcomeReason ?? state?.deferredReason,
    providerCalls: run?.providerCalls ?? [], question, assessment: summarizeQuestionQuality(item, run?.status, !!question) };
}

function evaluationCases(): readonly ProactiveQuestionEvaluationCase[] {
  return [...proactiveQuestionEvaluationCases, ...independentProactiveQuestionCases];
}

function setEvaluationEnvironment(uri: string) {
  Object.assign(process.env, {
    NOTE_DISCOVERY_EVAL_PROCESS_ONLY: 'true',
    MONGODB_URI: uri,
    NODE_ENV: 'test',
    AGENT_USAGE_LIMITS_DISABLED: 'false',
    PROACTIVE_QUESTION_ACCOUNT_IDS: '',
    ADMIN_LOCAL_PASSWORD_ONLY: 'false',
    JWT_SECRET: 'evaluation-unused',
    ADMIN_JWT_SECRET: 'evaluation-unused-admin-secret-00000000',
    ADMIN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    REDIS_URL: 'redis://127.0.0.1:6379',
    QQ_EMAIL_USER: 'evaluation@example.invalid',
    QQ_EMAIL_PASS: 'evaluation-unused',
  });
}

async function main() {
  const [caseId, ...extra] = process.argv.slice(2);
  if (caseId === '--list' && !extra.length) {
    console.log(JSON.stringify(evaluationCases().map(({ id, expected, rubric, priorAnswerAfterNote }) => ({
      id, expected, rubric, ...(priorAnswerAfterNote === undefined ? {} : { priorAnswerAfterNote }),
    })), null, 2));
    return;
  }
  const item = evaluationCases().find(value => value.id === caseId);
  if (!item || extra.length) throw new EvaluationSafetyError('EVAL_FIXED_CASE_REQUIRED');
  const { maxMicros, metadata, worstCaseMicros } = proactiveEvaluationPreflight(process.env);
  setEvaluationEnvironment(PROACTIVE_EVALUATION_URI);
  const [{ default: mongoose }, { config }, { ProactiveQuestionRun }, { default: NoteDiscoveryEnvironment },
    { getRuntimeDiscoveryProvider }] = await Promise.all([
    import('mongoose'), import('../config'), import('../models/NoteDiscoveryRun'), import('../models/NoteDiscoveryEnvironment'),
    import('../services/noteDiscoveryProvider'),
  ]);
  if (!config.NOTE_DISCOVERY_RUNNABLE || !config.PROACTIVE_QUESTION_ENABLED) throw new EvaluationSafetyError('EVAL_RUNTIME_UNAVAILABLE');
  await mongoose.connect(PROACTIVE_EVALUATION_URI, { serverSelectionTimeoutMS: 5_000 });
  const lock = mongoose.connection.collection('proactiveQuestionEvaluationLock');
  try { await lock.insertOne({ _id: 'single-evaluator' as never }); }
  catch { await mongoose.disconnect(); throw new EvaluationSafetyError('EVAL_BATCH_LOCKED'); }
  try {
    if (await NoteDiscoveryEnvironment.exists({}) || await mongoose.connection.collection('proactivequestionrollouts').findOne({})) {
      throw new EvaluationSafetyError('EVAL_DATABASE_CONFIG_OVERRIDE');
    }
    const approvals = mongoose.connection.collection('proactiveQuestionEvaluationApproval');
    await approvals.updateOne({ _id: 'fixed-batch' as never }, { $setOnInsert: { metadata } }, { upsert: true });
    const approval = await approvals.findOne({ _id: 'fixed-batch' as never });
    assertEvaluationBinding(approval?.metadata, metadata);
    const readLedgers = () => mongoose.connection.collection<ProactiveEvaluationLedger>('notediscoverybudgets').find({}).toArray();
    const readRuns = () => ProactiveQuestionRun.find({}, { status: 1, outcomeReason: 1, providerDeliveryUnknown: 1, providerCalls: 1 }).lean();
    const [ledgers, previousRuns] = await Promise.all([readLedgers(), readRuns()]);
    const reviewedRunId = process.env.PROACTIVE_QUESTION_EVAL_REVIEWED_REJECTION_RUN_ID?.trim();
    const reviewedRejection = assertProactiveEvaluationBatchSafe(ledgers, previousRuns, reviewedRunId);
    if (reviewedRejection) {
      const reviews = mongoose.connection.collection('proactiveQuestionEvaluationReviewedRejections');
      await reviews.updateOne({ _id: reviewedRejection.runId as never }, {
        $setOnInsert: { ...reviewedRejection, approvalId: metadata.approvalId, httpStatus: 400, reviewedAt: new Date() },
      }, { upsert: true });
    }
    const spentBeforeCase = evaluationSettlementSummary(ledgers).spentMicros;
    if (spentBeforeCase + worstCaseMicros > maxMicros) throw new EvaluationSafetyError('EVAL_BATCH_CAP_EXCEEDED');
    if (await ProactiveQuestionRun.exists({ status: { $in: ['queued', 'running'] } })) {
      throw new EvaluationSafetyError('EVAL_OTHER_RUN_PENDING');
    }
    let finalModelOutput: string | undefined;
    const getProvider: typeof getRuntimeDiscoveryProvider = async () => {
      const provider = await getRuntimeDiscoveryProvider();
      if (!provider || provider.model !== metadata.model
        || Number(provider.inputCnyPerMillion) !== metadata.settings.NOTE_DISCOVERY_MODEL_INPUT_CNY_PER_MILLION
        || Number(provider.outputCnyPerMillion) !== metadata.settings.NOTE_DISCOVERY_MODEL_OUTPUT_CNY_PER_MILLION) {
        throw new EvaluationSafetyError('EVAL_RUNTIME_PRICE_MISMATCH');
      }
      return {
        ...provider,
        prepare(...args) {
          const request = provider.prepare(...args);
          return {
            ...request,
            async send(signal) {
              const response = await request.send(signal);
              if (!args[2] && response.delivery === 'response_received' && response.response === 'ok') {
                finalModelOutput = response.content;
              }
              return response;
            },
          };
        },
      };
    };
    await getProvider();
    const result = await evaluateSyntheticProactiveQuestion(item, getProvider);
    const { owner: _owner, ...report } = result;
    const [finalLedgers, finalRuns] = await Promise.all([readLedgers(), readRuns()]);
    const settlement = evaluationSettlementSummary(finalLedgers);
    const caseReservations = result.runId ? finalLedgers.flatMap(row => row.reservations)
      .filter(row => row.runId.toString() === result.runId) : [];
    const caseSpentMicros = caseReservations.reduce((sum, row) => sum + (row.settledMicros ?? 0), 0);
    console.log(JSON.stringify({ caseId, expected: item.expected, rubric: item.rubric, model: metadata.model,
      ...report, caseSpentMicros, settlement, capMicros: maxMicros, reviewedRejection,
      ...(result.assessment === 'execution_failed' && finalModelOutput ? { finalSyntheticModelOutput: finalModelOutput } : {}),
    }, null, 2));
    assertProactiveEvaluationBatchSafe(finalLedgers, finalRuns, reviewedRunId);
    if (settlement.spentMicros > maxMicros) throw new EvaluationSafetyError('EVAL_BATCH_CAP_EXCEEDED');
    if (result.assessment === 'execution_failed') throw new EvaluationSafetyError('EVAL_CASE_EXECUTION_FAILED');
  } finally {
    try { await lock.deleteOne({ _id: 'single-evaluator' as never }); }
    finally { await mongoose.disconnect(); }
  }
}

if (require.main === module) main().catch(error => {
  console.error(JSON.stringify({ code: error instanceof EvaluationSafetyError ? error.code : 'EVAL_STOPPED' }));
  process.exitCode = 1;
});
