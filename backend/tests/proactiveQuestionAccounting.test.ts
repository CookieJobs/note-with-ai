import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Types } from 'mongoose';
import NoteDiscoveryBudget, { type BudgetReservation } from '../models/NoteDiscoveryBudget';
import { ProactiveQuestionRun } from '../models/NoteDiscoveryRun';
import { NoteDiscoveryBudgetService } from '../services/noteDiscoveryBudgetService';
import { reconcileTerminalProactiveQuestionReservations } from '../services/proactiveQuestionAccounting';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

const originalTime = new Date('2026-11-18T23:59:59Z');
const future = new Date('2026-11-19T00:03:00Z');
const pricedCall = {
  provider: 'test-provider', model: 'test-model', inputCnyPerMillion: 1, outputCnyPerMillion: 1,
  maxInputTokens: 10, maxOutputTokens: 10,
};

const budget = new NoteDiscoveryBudgetService({
  enabled: true, userCapMicros: 40, globalCapMicros: 5000, attemptCapMicros: 30,
}, () => originalTime);

async function reserve() {
  const userId = new Types.ObjectId();
  const run = await ProactiveQuestionRun.create({
    userId, idempotencyKey: 'local-day', watermark: { changedAt: originalTime },
    status: 'running', generation: 1, leaseToken: 'legacy-token', leaseUntil: new Date('2026-11-19T00:02:00Z'),
  });
  const reservation = await budget.reserve(run.id, String(userId), 1, pricedCall, undefined, 'proactive_question');
  assert.ok(reservation);
  return { run, reservation, userId };
}

describe('legacy proactive-question settlement', noteDiscoveryMongoTestOptions, () => {
  let cleanup: () => Promise<void>;

  before(async () => {
    cleanup = await connectNoteDiscoveryTestMongo('budget');
    await Promise.all([NoteDiscoveryBudget.init(), ProactiveQuestionRun.init()]);
  });
  after(async () => { await cleanup?.(); });

  it('finds only expired exact-fence terminal attempts and settles each once on its original ledger', async () => {
    const failed = await reserve();
    const cancelled = await reserve();
    const running = await reserve();
    const staleFence = await reserve();
    const otherKind = await reserve();
    const removedRun = await reserve();
    await ProactiveQuestionRun.updateOne({ _id: failed.run._id }, { $set: { status: 'failed' } });
    await ProactiveQuestionRun.updateOne({ _id: cancelled.run._id }, { $set: { status: 'cancelled' } });
    await ProactiveQuestionRun.updateOne({ _id: staleFence.run._id }, { $set: { status: 'failed', generation: 2 } });
    await ProactiveQuestionRun.updateOne({ _id: otherKind.run._id }, { $set: { status: 'failed' } });
    await ProactiveQuestionRun.deleteOne({ _id: removedRun.run._id });
    await NoteDiscoveryBudget.updateOne({ 'reservations.id': otherKind.reservation.id }, {
      $set: { 'reservations.$.operationKind': 'discovery' },
    });
    const signal = new AbortController().signal;
    assert.equal(await reconcileTerminalProactiveQuestionReservations(signal, originalTime, budget), 0);
    const attempts = await Promise.all([
      reconcileTerminalProactiveQuestionReservations(signal, future, budget),
      reconcileTerminalProactiveQuestionReservations(signal, future, budget),
    ]);
    assert.equal(attempts.reduce((sum, count) => sum + count, 0), 2);
    assert.equal(await reconcileTerminalProactiveQuestionReservations(signal, future, budget), 0);
    const ledger = await NoteDiscoveryBudget.findById(failed.reservation.day).lean();
    assert.ok(ledger);
    assert.equal(ledger.reservedTotalMicros, 80);
    assert.equal(ledger.spentTotalMicros, 40);
    for (const { reservation } of [failed, cancelled]) {
      const stored: BudgetReservation | undefined = ledger.reservations.find(({ id }) => id === reservation.id);
      assert.deepEqual([stored?.state, stored?.delivery, stored?.outcome, stored?.settledMicros], [
        'settled', 'delivery_unknown', 'unknown', 20,
      ]);
    }
    for (const { reservation } of [running, staleFence, otherKind, removedRun]) {
      assert.equal(ledger.reservations.find(({ id }) => id === reservation.id)?.state, 'reserved');
    }
    assert.equal(await NoteDiscoveryBudget.findById('2026-11-19'), null);
  });
  it('honors worker cancellation and processes at most 20 reservations per reconciliation', async () => {
    const candidates = await Promise.all(Array.from({ length: 21 }, () => reserve()));
    await ProactiveQuestionRun.updateMany({ _id: { $in: candidates.map(({ run }) => run._id) } }, {
      $set: { status: 'cancelled' },
    });
    const controller = new AbortController();
    controller.abort();
    assert.equal(await reconcileTerminalProactiveQuestionReservations(controller.signal, future, budget), 0);
    const { signal } = new AbortController();
    assert.equal(await reconcileTerminalProactiveQuestionReservations(signal, future, budget), 20);
    assert.equal(await reconcileTerminalProactiveQuestionReservations(signal, future, budget), 1);
  });
});
