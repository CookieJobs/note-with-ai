import { type PipelineStage } from 'mongoose';
import NoteDiscoveryBudget from '../models/NoteDiscoveryBudget';
import { ProactiveQuestionRun } from '../models/NoteDiscoveryRun';
import { noteDiscoveryBudgetService } from './noteDiscoveryBudgetService';

const batchSize = 20;
const sweepIntervalMs = 60_000;
let nextSweepAt = 0;

/** Settle the old terminal runs that could exit before the ledger accepted settlement. */
export async function reconcileTerminalProactiveQuestionReservations(
  signal: AbortSignal,
  now = new Date(),
  budget = noteDiscoveryBudgetService,
): Promise<number> {
  if (signal.aborted) return 0;
  const pipeline: PipelineStage[] = [
    { $match: { reservations: { $elemMatch: { operationKind: 'proactive_question', state: 'reserved', leaseUntil: { $lte: now } } } } },
    { $project: { reservations: { $filter: { input: '$reservations', as: 'row', cond: { $and: [
      { $eq: ['$$row.operationKind', 'proactive_question'] }, { $eq: ['$$row.state', 'reserved'] },
      { $lte: ['$$row.leaseUntil', now] },
    ] } } } } },
    { $unwind: '$reservations' },
    { $lookup: { from: ProactiveQuestionRun.collection.name, localField: 'reservations.runId', foreignField: '_id', as: 'run' } },
    { $unwind: '$run' },
    { $match: { 'run.status': { $in: ['failed', 'cancelled'] }, 'run.cleanupRequested': { $ne: true },
      $or: [{ 'run.leaseUntil': { $lte: now } }, { 'run.leaseUntil': null }],
      $expr: { $and: [
        { $eq: ['$run.userId', '$reservations.userId'] }, { $eq: ['$run.generation', '$reservations.generation'] },
        { $eq: ['$run.leaseToken', '$reservations.leaseToken'] },
      ] },
    } },
    { $limit: batchSize },
    { $project: { _id: 0, reservationId: '$reservations.id' } },
  ];
  const candidates = await NoteDiscoveryBudget.aggregate<{ reservationId: string }>(pipeline).option({ maxTimeMS: 3000 });
  let reconciled = 0;
  for (const { reservationId } of candidates) {
    if (signal.aborted) break;
    if (await budget.recoverTerminalProactiveQuestionReservation(reservationId, now)) reconciled++;
  }
  return reconciled;
}

export async function recoverLegacyProactiveQuestionReservations(signal: AbortSignal): Promise<void> {
  const now = new Date();
  if (signal.aborted || now.getTime() < nextSweepAt) return;
  nextSweepAt = now.getTime() + sweepIntervalMs;
  await reconcileTerminalProactiveQuestionReservations(signal, now);
}
