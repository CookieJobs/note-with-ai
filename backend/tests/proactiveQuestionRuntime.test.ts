import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { config } from '../config';
import { Note } from '../models/Note';
import User from '../models/User';
import NoteDiscoveryEnvironment from '../models/NoteDiscoveryEnvironment';
import NoteDiscoveryPreference from '../models/NoteDiscoveryPreference';
import NoteDiscoveryBudget from '../models/NoteDiscoveryBudget';
import { ProactiveQuestionRun } from '../models/NoteDiscoveryRun';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { createDiscoveryProvider } from '../services/noteDiscoveryProvider';
import { noteDiscoveryBudgetService } from '../services/noteDiscoveryBudgetService';
import { discoveryLocalDate } from '../services/noteDiscoveryScheduleService';
import { saveNoteDiscoveryBilling } from '../services/noteDiscoveryEnvironment';
import { runProactiveQuestionForAccount, tickProactiveQuestions } from '../services/proactiveQuestionRuntime';
import { fixturePrice, providerResponse } from './noteDiscoveryRunnerFixture';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

async function setup() {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const owner = new Types.ObjectId().toHexString();
  const enabled = config.PROACTIVE_QUESTION_ENABLED;
  config.PROACTIVE_QUESTION_ENABLED = true;
  await Promise.all([ProactiveQuestionRun.init(), ProactiveQuestionState.init(), NoteDiscoveryBudget.init()]);
  await User.collection.insertOne({ _id: new Types.ObjectId(owner), email: owner + '@runtime-fixture.invalid',
    proactiveQuestionAccess: true, isActive: true });
  await Note.create({ userId: owner, title: '选择与经历', content: '我以前考虑做管理，最近对带新人有了新理解。' });
  await NoteDiscoveryEnvironment.create({ _id: 'note-discovery', enabled: true, billingRevision: 'original',
    billing: { model: config.NOTE_DISCOVERY_MODEL, embeddingProvider: config.EMBEDDING_PROVIDER, embeddingModel: config.EMBEDDING_MODEL,
      inputPrice: 2, outputPrice: 8, embeddingPrice: 0, userCapMicros: 500_000, globalCapMicros: 2_000_000, attemptCapMicros: 100_000 },
  });
  return { owner, cleanup: async () => { config.PROACTIVE_QUESTION_ENABLED = enabled; await cleanup(); } };
}

test('O1: repeated edits do not dispatch a second paid run in the account local day', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  try {
    const timeZone = 'Pacific/Kiritimati';
    await NoteDiscoveryPreference.create({ userId: owner, timeZone });
    let requests = 0;
    const provider = createDiscoveryProvider(fixturePrice, async () => {
      requests++;
      return providerResponse({ type: 'no_result', reason: 'thin_evidence' });
    });
    const probe = () => runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), { getProvider: async () => provider });
    await probe();
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: new Date(0) } });
    await probe();
    assert.equal(requests, 3);
    const run = await ProactiveQuestionRun.findOne({ userId: owner }).lean();
    assert(run?.startedAt);
    assert.equal(run.idempotencyKey, discoveryLocalDate(run.startedAt, timeZone));
    assert.equal(run.status, 'no_result');
    assert.equal(run.retryCount, undefined);

    await Note.create({ userId: owner, content: '第二次编辑引入新的文字。' });
    await probe();
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: new Date(0) } });
    await probe();
    const deferred = await ProactiveQuestionState.findOne({ owner }).lean();
    assert.equal(deferred?.deferredReason, 'daily_limit');
    assert(deferred.dueAt);
    assert.notEqual(discoveryLocalDate(deferred.dueAt, timeZone), run.idempotencyKey);
    assert.equal(discoveryLocalDate(new Date(deferred.dueAt.getTime() - 1), timeZone), run.idempotencyKey);
    assert.equal(requests, 3);
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner }), 1);
  } finally { await cleanup(); }
});

test('a spare is deferred when the current question already consumed the account daily run', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  try {
    const now = new Date();
    const timeZone = 'Pacific/Kiritimati';
    await NoteDiscoveryPreference.create({ userId: owner, timeZone });
    await ProactiveQuestionRun.init();
    await ProactiveQuestionRun.create({
      userId: owner, idempotencyKey: discoveryLocalDate(now, timeZone),
      status: 'completed', watermark: { changedAt: now }, startedAt: now, finishedAt: now,
    });
    const note = await Note.findOne({ userId: owner }).orFail();
    const current = {
      id: new Types.ObjectId().toHexString(), text: '你还想考虑管理岗吗？', whyNow: '你的笔记记录了最新考虑。',
      topicKey: 'career', angle: 'mentoring', evidence: [{ noteId: note.id, revision: note.revision, excerpt: note.content }],
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
    await ProactiveQuestionState.create({ owner, question: current });
    const provider = createDiscoveryProvider(fixturePrice, async () => assert.fail('daily quota must prevent dispatch'));
    const probe = () => runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), { getProvider: async () => provider });
    await probe();
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: now } });
    await probe();
    const state = await ProactiveQuestionState.findOne({ owner }).lean();
    assert.equal(state?.deferredReason, 'daily_limit');
    assert.equal(state?.question?.id, current.id);
    assert.equal(state?.spareQuestion, undefined);
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner }), 1);
    assert.equal(await NoteDiscoveryBudget.countDocuments(), 0);
  } finally { await cleanup(); }
});

test('uncapped proactive questions run without shared billing or budget reservations', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  const previous = config.AGENT_USAGE_LIMITS_DISABLED;
  try {
    config.AGENT_USAGE_LIMITS_DISABLED = true;
    await NoteDiscoveryEnvironment.updateOne({ _id: 'note-discovery' }, { $set: { enabled: false }, $unset: { billing: 1 } });
    let requests = 0;
    const provider = createDiscoveryProvider(fixturePrice, async () => {
      requests++;
      return providerResponse({ type: 'no_result', reason: 'thin_evidence' });
    });
    const probe = () => runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), { getProvider: async () => provider });
    await probe();
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: new Date(0) } });
    assert.equal(await probe(), true);
    assert.equal(requests, 3);
    assert.equal((await ProactiveQuestionRun.findOne({ userId: owner }).lean())?.status, 'no_result');
    assert.equal(await NoteDiscoveryBudget.countDocuments(), 0);
    assert.equal((await saveNoteDiscoveryBilling({
      model: config.NOTE_DISCOVERY_MODEL, embeddingProvider: config.EMBEDDING_PROVIDER, embeddingModel: config.EMBEDDING_MODEL,
      inputPrice: '2', outputPrice: '8', embeddingPrice: '0',
    })).configured, true);
  } finally { config.AGENT_USAGE_LIMITS_DISABLED = previous; await cleanup(); }
});

test('O2: changed billing after reservation prevents dispatch and releases the unsent attempt', noteDiscoveryMongoTestOptions, async t => {
  const { owner, cleanup } = await setup();
  try {
    let requests = 0;
    let reservations = 0;
    const provider = createDiscoveryProvider(fixturePrice, async () => {
      requests++;
      return providerResponse({ type: 'no_result', reason: 'thin_evidence' });
    });
    const reserve = noteDiscoveryBudgetService.reserve.bind(noteDiscoveryBudgetService);
    t.mock.method(noteDiscoveryBudgetService, 'reserve', async (...params: Parameters<typeof reserve>) => {
      const reservation = await reserve(...params);
      assert(reservation);
      reservations++;
      await NoteDiscoveryEnvironment.updateOne({ _id: 'note-discovery' }, { $set: { billingRevision: randomUUID() } });
      return reservation;
    });
    const options = { getProvider: async () => provider };
    await runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), options);
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: new Date(0) } });
    await runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), options);

    assert.equal(reservations, 1);
    assert.equal(requests, 0);
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner }), 0);
    const state = await ProactiveQuestionState.findOne({ owner }).lean();
    assert.equal(state?.deferredReason, 'billing_changed');
    const ledger = await NoteDiscoveryBudget.findOne().lean();
    assert.equal(ledger?.reservedTotalMicros, 0);
    assert.equal(ledger?.spentTotalMicros, 0);
    assert.equal(ledger?.reservations[0].delivery, 'not_sent');
  } finally { await cleanup(); }
});

test('O2: a billing change after dispatch still settles the known cost and blocks later requests', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  try {
    let requests = 0;
    const provider = createDiscoveryProvider(fixturePrice, async () => {
      requests++;
      await NoteDiscoveryEnvironment.updateOne({ _id: 'note-discovery' }, { $set: { billingRevision: randomUUID() } });
      return providerResponse({ type: 'no_result', reason: 'thin_evidence' });
    });
    const options = { getProvider: async () => provider };
    await runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), options);
    await ProactiveQuestionState.updateOne({ owner }, { $set: { dueAt: new Date(0) } });
    await runProactiveQuestionForAccount(owner, AbortSignal.timeout(10_000), options);
    assert.equal(requests, 1);
    const run = await ProactiveQuestionRun.findOne({ userId: owner }).lean();
    assert.equal(run?.status, 'failed');
    assert.equal(run?.outcomeReason, 'billing_changed');
    const ledger = await NoteDiscoveryBudget.findOne().lean();
    assert.equal(ledger?.reservedTotalMicros, 0);
    assert.equal(ledger?.spentTotalMicros, 680);
    assert.equal(ledger?.reservations[0].outcome, 'known');
    assert.equal(await ProactiveQuestionState.exists({ owner, 'question.id': { $exists: true } }), null);
  } finally { await cleanup(); }
});

test('B4/O1: a restarted worker recovers expired active accounting with generation off', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  try {
    const run = await ProactiveQuestionRun.create({ userId: owner, idempotencyKey: 'process-lost-fixture',
      watermark: { changedAt: new Date() }, status: 'running', generation: 1, leaseToken: 'lost-worker',
      leaseUntil: new Date(Date.now() + 30_000),
    });
    const reservation = await noteDiscoveryBudgetService.reserve(run.id, owner, 1, {
      provider: 'deepseek', model: config.NOTE_DISCOVERY_MODEL, inputCnyPerMillion: 2, outputCnyPerMillion: 8,
      maxInputTokens: 10, maxOutputTokens: 5,
    }, undefined, 'proactive_question');
    assert(reservation);
    // Recreate the durable state left behind by a process exit after the request may have been sent.
    await ProactiveQuestionRun.updateOne({ _id: run._id }, { $set: { leaseUntil: new Date(0) } });
    config.PROACTIVE_QUESTION_ENABLED = false;
    await Promise.all([tickProactiveQuestions(AbortSignal.timeout(10_000)), tickProactiveQuestions(AbortSignal.timeout(10_000))]);
    const recovered = await ProactiveQuestionRun.findById(run._id).lean();
    assert.equal(recovered?.status, 'failed');
    assert.equal(recovered?.outcomeReason, 'expired_lease');
    assert.equal(recovered?.cleanupRequested, undefined);
    const ledger = await NoteDiscoveryBudget.findOne().lean();
    assert.equal(ledger?.reservedTotalMicros, 0);
    assert.equal(ledger?.spentTotalMicros, reservation.reservedMicros);
    assert.equal(ledger?.reservations[0].delivery, 'delivery_unknown');
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner }), 1);
  } finally { await cleanup(); }
});

test('B5: concurrent workers with a slow provider dispatch each backlogged account once and settle every paid call once', noteDiscoveryMongoTestOptions, async () => {
  const { owner, cleanup } = await setup();
  try {
    const others = [new Types.ObjectId().toHexString(), new Types.ObjectId().toHexString()];
    for (const id of others) {
      await User.collection.insertOne({ _id: new Types.ObjectId(id), email: id + '@runtime-fixture.invalid',
        proactiveQuestionAccess: true, isActive: true });
      await Note.create({ userId: id, title: '选择与经历', content: '我以前考虑做管理，最近对带新人有了新理解。' });
    }
    const owners = [owner, ...others];
    await NoteDiscoveryPreference.insertMany(owners.map(id => ({ userId: id, timeZone: 'UTC' })));
    let dispatched = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const provider = createDiscoveryProvider(fixturePrice, async () => {
      dispatched += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 200));
      inFlight -= 1;
      return providerResponse({ type: 'no_result', reason: 'thin_evidence' });
    });
    const getProvider = async () => provider;
    const probe = (id: string) => runProactiveQuestionForAccount(id, AbortSignal.timeout(10_000), { getProvider });
    for (const id of owners) {
      await probe(id);
      await ProactiveQuestionState.updateOne({ owner: id }, { $set: { dueAt: new Date(0) } });
    }
    // Two worker loops hit the same backlog at the same time; the provider is deliberately slow.
    await Promise.all(owners.flatMap(id => [probe(id), probe(id)]));
    const day = discoveryLocalDate(new Date(), 'UTC');
    const [ledger, runs] = await Promise.all([
      NoteDiscoveryBudget.findById(day).lean(),
      ProactiveQuestionRun.find({ userId: { $in: owners } }).lean(),
    ]);
    assert.equal(dispatched, 9);
    assert.equal(maxInFlight, 3);
    assert.equal(runs.length, 3);
    assert.deepEqual(runs.map(run => run.status).sort(), ['no_result', 'no_result', 'no_result']);
    const runIds = runs.map(run => run._id.toHexString());
    const ours = (ledger?.reservations ?? []).filter(item => runIds.includes(String(item.runId)));
    assert.equal(ours.length, 9);
    assert.equal(ledger?.reservedTotalMicros, 0);
    assert.equal(ledger?.spentTotalMicros, ledger?.reservations.reduce((sum, item) => sum + (item.settledMicros ?? 0), 0));
    assert.ok(ours.every(item => item.state === 'settled' && item.outcome === 'known'));
    assert.equal(ours.reduce((sum, item) => sum + (item.settledMicros ?? 0), 0), 9 * (100 * 2 + 60 * 8));
    for (const id of owners) {
      assert.equal(await ProactiveQuestionRun.countDocuments({ userId: id }), 1);
    }
  } finally { await cleanup(); }
});
