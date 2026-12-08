import { Types, type PipelineStage } from 'mongoose';
import InspirationRun from '../../models/InspirationRun';
import NoteDiscoveryRun, { ProactiveQuestionRun } from '../../models/NoteDiscoveryRun';
import NoteDiscoveryPreference from '../../models/NoteDiscoveryPreference';
import { ProactiveQuestionState } from '../../models/ProactiveQuestionState';
import User from '../../models/User';
import { noteDiscoveryAccountFilter } from '../noteDiscoveryAccess';
import { proactiveQuestionAccountFilter } from '../proactiveQuestionRollout';
import { PROACTIVE_QUESTION_CAPACITY } from '../proactiveQuestionStore';

type QueueAgent = 'note_discovery' | 'proactive_question' | 'inspiration';
type QueueStatus = 'waiting' | 'scheduled' | 'running' | 'expired' | 'deferred' | 'holding_result';
interface QueueRow {
  id: string;
  owner: Types.ObjectId;
  status: QueueStatus;
  phase: string;
  nextAt?: Date;
  pendingAt?: Date;
  leaseUntil?: Date;
  reason?: string;
}

function permitted(ownerField: string, filter: Record<string, unknown>): [PipelineStage.Lookup, PipelineStage.Match] {
  return [
    { $lookup: { from: User.collection.name, let: { ownerId: ownerField },
      pipeline: [{ $match: { ...filter, $expr: { $eq: ['$_id', '$$ownerId'] } } }, { $project: { _id: 1 } }], as: 'eligible' } },
    { $match: { 'eligible.0': { $exists: true } } },
  ];
}

export async function readAdminTaskQueue(input: { agent: QueueAgent; id?: string; owner?: string; state?: QueueStatus; page: number }, now = new Date()) {
  const owner = input.owner ? new Types.ObjectId(input.owner) : undefined;
  const byId = input.id ? { _id: new Types.ObjectId(input.id) } : {};
  const byUser = owner ? { userId: owner } : {};
  const proactive = input.agent === 'proactive_question';
  const inspiration = input.agent === 'inspiration';
  const model = inspiration ? InspirationRun : proactive ? ProactiveQuestionRun : NoteDiscoveryRun;
  const runningStatus = { $cond: [{ $gt: ['$leaseUntil', now] }, 'running', 'expired'] };
  const queuedStatus = { $cond: [{ $gt: ['$availableAt', now] }, 'scheduled', 'waiting'] };
  const pipeline: PipelineStage[] = inspiration ? [
    { $match: { ...byId, ...byUser, state: { $in: ['queued', 'claimed', 'provider_started'] } } },
    { $project: {
      id: { $toString: '$_id' }, owner: '$userId', phase: '$state', nextAt: '$cycleAt', leaseUntil: 1, reason: '$contextReason',
      status: { $cond: [{ $eq: ['$state', 'queued'] }, 'waiting', runningStatus] },
    } },
  ] : [
    { $match: { ...byId, ...byUser, status: { $in: ['queued', 'running'] } } },
    { $project: {
      id: { $toString: '$_id' }, owner: '$userId', phase: 'run', leaseUntil: 1,
      status: { $cond: [{ $eq: ['$status', 'running'] }, runningStatus, queuedStatus] },
      nextAt: { $cond: [{ $eq: ['$status', 'queued'] }, '$availableAt', null] }, pendingAt: '$pendingAvailableAt',
      reason: { $ifNull: ['$outcomeReason', '$failureCategory'] },
    } },
  ];

  const availableQuestionExpirations = { $filter: {
    input: { $concatArrays: [
      [{ $ifNull: ['$question.expiresAt', null] }],
      { $ifNull: ['$preparedQuestions.expiresAt', []] },
      [{ $ifNull: ['$spareQuestion.expiresAt', null] }],
    ] },
    as: 'expiry', cond: { $gt: ['$$expiry', now] },
  } };
  const questionSlotsFull = { $gte: [{ $size: availableQuestionExpirations }, PROACTIVE_QUESTION_CAPACITY] };
  if (proactive) pipeline.push({ $unionWith: { coll: ProactiveQuestionState.collection.name, pipeline: [
    { $match: { ...byId, ...(owner ? { owner } : {}), automaticEnabled: true, dueAt: { $type: 'date' },
      $expr: { $gt: ['$changedVersion', '$scannedVersion'] } } },
    ...permitted('$owner', proactiveQuestionAccountFilter()),
    { $lookup: { from: ProactiveQuestionRun.collection.name, localField: 'owner', foreignField: 'userId',
      pipeline: [{ $match: { status: { $in: ['queued', 'running'] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: 'runs' } },
    { $match: { 'runs.0': { $exists: false } } },
    { $project: { id: { $toString: '$_id' }, owner: 1, phase: 'scan', reason: '$deferredReason', leaseUntil: '$lease.expiresAt',
      nextAt: { $cond: [questionSlotsFull,
        { $max: ['$dueAt', { $min: availableQuestionExpirations }] }, '$dueAt'] },
      status: { $switch: { branches: [
        { case: { $gt: ['$lease.expiresAt', now] }, then: 'running' },
        { case: questionSlotsFull, then: 'holding_result' },
        { case: { $and: [{ $gt: ['$dueAt', now] }, { $or: [
          { $ne: [{ $ifNull: ['$deferredReason', null] }, null] }, { $gt: ['$failureCount', 0] },
        ] }] }, then: 'deferred' },
        { case: { $gt: ['$dueAt', now] }, then: 'scheduled' },
      ], default: 'waiting' } },
    } },
  ] } });
  if (input.agent === 'note_discovery') pipeline.push({ $unionWith: { coll: NoteDiscoveryPreference.collection.name, pipeline: [
    { $match: { ...byId, ...byUser, automaticEnabled: true, 'schedule.dueAt': { $type: 'date' }, 'schedule.changedWatermark': { $exists: true },
      $expr: { $gt: [
        ['$schedule.changedWatermark.changedAt', { $ifNull: ['$schedule.changedWatermark.noteId', ''] }, { $ifNull: ['$schedule.changedWatermark.revision', 0] }],
        ['$schedule.lastSuccessfulWatermark.changedAt', { $ifNull: ['$schedule.lastSuccessfulWatermark.noteId', ''] }, { $ifNull: ['$schedule.lastSuccessfulWatermark.revision', 0] }],
      ] },
    } },
    ...permitted('$userId', noteDiscoveryAccountFilter()),
    { $lookup: { from: NoteDiscoveryRun.collection.name, localField: 'userId', foreignField: 'userId',
      pipeline: [{ $match: { status: { $in: ['queued', 'running'] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: 'runs' } },
    { $match: { 'runs.0': { $exists: false } } },
    { $project: {
      id: { $toString: '$_id' }, owner: '$userId', phase: 'scan', nextAt: '$schedule.dueAt',
      status: { $cond: [{ $gt: ['$schedule.dueAt', now] }, 'scheduled', 'waiting'] },
    } },
  ] } });
  const pageSize = 20;
  pipeline.push({ $facet: {
    counts: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
    items: [
      ...(input.state ? [{ $match: { status: input.state } }] : []),
      { $sort: { nextAt: 1, id: 1, phase: 1 } },
      { $skip: (input.page - 1) * pageSize },
      { $limit: pageSize + 1 },
      { $project: { _id: 0, id: 1, owner: 1, status: 1, phase: 1, nextAt: 1, pendingAt: 1, leaseUntil: 1, reason: 1 } },
    ],
  } });
  const [snapshot] = await model.aggregate<{ counts: { _id: QueueStatus; count: number }[]; items: QueueRow[] }>(pipeline)
    .option({ maxTimeMS: 5000 });
  return { counts: Object.fromEntries(snapshot.counts.map(row => [row._id, row.count])),
    items: snapshot.items.slice(0, pageSize), hasNext: snapshot.items.length > pageSize };
}
