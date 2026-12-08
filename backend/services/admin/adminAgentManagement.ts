import { Types, type PipelineStage } from 'mongoose';
import { config } from '../../config';
import User from '../../models/User';
import Chat from '../../models/Chat';
import NoteDiscovery from '../../models/NoteDiscovery';
import NoteDiscoveryPreference from '../../models/NoteDiscoveryPreference';
import NoteDiscoveryRun, { ProactiveQuestionRun } from '../../models/NoteDiscoveryRun';
import NoteDiscoveryBudget from '../../models/NoteDiscoveryBudget';
import { ProactiveQuestionState } from '../../models/ProactiveQuestionState';
import ProductEvent from '../../models/ProductEvent';
import { isDiscoveryUserCleaningUp } from '../../models/NoteDiscoveryCleanup';
import { hasNoteDiscoveryGrant, isNoteDiscoveryAccessGranted, noteDiscoveryAccountFilter } from '../noteDiscoveryAccess';
import { getNoteDiscoveryEnvironment } from '../noteDiscoveryEnvironment';
import { getProactiveQuestionRollout, hasProactiveQuestionAccess, proactiveQuestionAccountFilter } from '../proactiveQuestionRollout';
import { canUseDiscovery } from '../noteDiscoveryService';
import { visibleQuestion } from '../proactiveQuestionStore';
import { ErrorHandler } from '../../utils/errorHandler';
import { maskEmail } from './adminUserService';

export type AgentKind = 'note_discovery' | 'proactive_question';
export type ResultKind = 'discovery' | 'current' | 'answered';
const pageSize = 20;
const timeLimit = 5000;
const runModel = (agent: AgentKind) => agent === 'note_discovery' ? NoteDiscoveryRun : ProactiveQuestionRun;

function pageOf<T>(rows: T[]) {
  return { items: rows.slice(0, pageSize), hasNext: rows.length > pageSize };
}

interface AccountRow {
  _id: Types.ObjectId;
  username?: string;
  email: string;
  isActive?: boolean;
  noteDiscoveryAccess?: boolean;
  proactiveQuestionAccess?: boolean;
}

export async function listAgentAccounts(input: { q: string; page: number; granted?: AgentKind }) {
  const escaped = input.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lookup = [
    { username: { $regex: escaped, $options: 'i' } },
    { email: { $regex: escaped, $options: 'i' } },
    ...(/^[a-f\d]{24}$/i.test(input.q) ? [{ _id: new Types.ObjectId(input.q) }] : []),
  ];
  const grants = input.granted === 'note_discovery' ? noteDiscoveryAccountFilter()
    : input.granted === 'proactive_question' ? proactiveQuestionAccountFilter() : {};
  const rows = await User.find({ $and: [grants, ...(input.q ? [{ $or: lookup }] : [])] })
    .select('username email isActive +noteDiscoveryAccess +proactiveQuestionAccess')
    .sort({ _id: -1 }).skip((input.page - 1) * pageSize).limit(pageSize + 1).maxTimeMS(timeLimit).lean<AccountRow[]>();
  return pageOf(rows.map(row => ({
    id: String(row._id), username: row.username || '', maskedEmail: maskEmail(row.email),
    isActive: row.isActive !== false,
    note_discovery: hasNoteDiscoveryGrant(String(row._id), row.noteDiscoveryAccess),
    proactive_question: row.proactiveQuestionAccess ?? config.PROACTIVE_QUESTION_ACCOUNT_IDS.includes(String(row._id)),
  })));
}

export async function getAgentManagementStatus() {
  const [discovery, rollout, discoveryCount, questionCount] = await Promise.all([
    getNoteDiscoveryEnvironment(),
    getProactiveQuestionRollout(),
    User.countDocuments(noteDiscoveryAccountFilter()).maxTimeMS(timeLimit),
    User.countDocuments(proactiveQuestionAccountFilter()).maxTimeMS(timeLimit),
  ]);
  return {
    worker: { online: !!rollout.workerSeenAt && Date.now() - rollout.workerSeenAt.getTime() < 60_000, seenAt: rollout.workerSeenAt },
    note_discovery: { enabled: discovery.enabled, runnable: discovery.runnable, grantedCount: discoveryCount, loop: rollout.noteDiscoveryLoop },
    proactive_question: { enabled: rollout.enabled, runnable: rollout.enabled && discovery.runnable, grantedCount: questionCount, loop: rollout.proactiveQuestionLoop },
  };
}

export async function listAgentRuns(input: { agent: AgentKind; id?: string; owner?: string; status?: string; page: number }) {
  const rows = await runModel(input.agent).find({
    ...(input.id ? { _id: input.id } : {}),
    ...(input.owner ? { userId: input.owner } : {}), ...(input.status ? { status: input.status } : {}),
  }).select('_id userId status createdAt startedAt finishedAt availableAt failureCategory outcomeReason usage.costCnyMicros providerCalls')
    .sort({ createdAt: -1, _id: -1 }).skip((input.page - 1) * pageSize).limit(pageSize + 1).maxTimeMS(timeLimit).lean();
  // Settled known outcomes only. A reserve or unknown delivery is not an actual known charge.
  const charges = await NoteDiscoveryBudget.aggregate<{ _id: Types.ObjectId; known: number; unknown: number }>([
    { $match: { 'reservations.runId': { $in: rows.map(row => row._id) } } },
    { $unwind: '$reservations' },
    { $match: { 'reservations.runId': { $in: rows.map(row => row._id) } } },
    { $group: {
      _id: '$reservations.runId',
      known: { $sum: { $cond: [{ $eq: ['$reservations.outcome', 'known'] }, '$reservations.settledMicros', 0] } },
      unknown: { $sum: { $cond: [{ $eq: ['$reservations.outcome', 'known'] }, 0, 1] } },
    } },
  ]).option({ maxTimeMS: timeLimit });
  const prices = new Map(charges.map(row => [String(row._id), row]));
  return pageOf(rows.map(row => {
    const price = prices.get(String(row._id));
    return { id: String(row._id), owner: String(row.userId), status: row.status, createdAt: row.createdAt,
      startedAt: row.startedAt, finishedAt: row.finishedAt, availableAt: row.availableAt,
      ...(row.providerCalls?.length ? { providerCalls: row.providerCalls.map(call => ({
        attempt: call.attempt, requestId: call.requestId, model: call.model, startedAt: call.startedAt,
        finishedAt: call.finishedAt, durationMs: call.durationMs, delivery: call.delivery, response: call.response,
        phase: call.phase, code: call.code, httpStatus: call.httpStatus,
      })) } : {}),
      failure: row.outcomeReason ?? row.failureCategory ?? null, costMicros: price ? (price.unknown ? null : price.known) : row.usage?.costCnyMicros ?? null };
  }));
}

export async function getAgentAccountDiagnostics(agent: AgentKind, owner: string) {
  const latestRun = runModel(agent).findOne({ userId: owner }).sort({ createdAt: -1, _id: -1 })
    .select('status failureCategory outcomeReason availableAt createdAt startedAt finishedAt').maxTimeMS(timeLimit).lean();
  if (agent === 'note_discovery') {
    const [eligible, preference, last, candidate] = await Promise.all([
      isNoteDiscoveryAccessGranted(owner),
      NoteDiscoveryPreference.findOne({ userId: owner }).select('automaticEnabled schedule.dueAt').lean(),
      latestRun,
      NoteDiscovery.aggregate([
        { $match: { userId: new Types.ObjectId(owner), status: 'ready' } },
        ...publishedDiscoveryStages(), { $limit: 1 }, { $project: { _id: 1 } },
      ]).option({ maxTimeMS: timeLimit }),
    ]);
    return { eligible, automaticEnabled: preference?.automaticEnabled ?? false, last, hasCandidate: candidate.length > 0,
      nextCheckAt: preference?.schedule?.dueAt ?? (last?.status === 'queued' ? last.availableAt : null),
      deferredReason: last?.failureCategory ?? null, inspected: !!preference?.schedule || !!last, failureCount: 0 };
  }
  const [eligible, state, last] = await Promise.all([
    hasProactiveQuestionAccess(owner),
    ProactiveQuestionState.findOne({ owner }).select('automaticEnabled dueAt deferredReason failureCount lastOutcome').lean(),
    latestRun,
  ]);
  const recorded = !state?.lastOutcome && last?.status === 'completed'
    ? await ProductEvent.findOne({
      userId: owner, name: 'proactive_question_prepared', occurredAt: { $gte: last.startedAt ?? last.createdAt },
    }).select('properties.outcome').sort({ occurredAt: -1 }).maxTimeMS(timeLimit).lean<{ properties?: { outcome?: string } } | null>()
    : null;
  const lastOutcome = state?.lastOutcome ?? (recorded?.properties?.outcome === 'ready' ? 'ready'
    : ['no_result', 'suppressed'].includes(recorded?.properties?.outcome ?? '') ? 'no_result' : null);
  return { eligible, automaticEnabled: state?.automaticEnabled ?? true, last,
    hasCandidate: eligible && !!await visibleQuestion(owner),
    nextCheckAt: state?.dueAt ?? null, deferredReason: state?.deferredReason ?? last?.outcomeReason ?? last?.failureCategory ?? null,
    inspected: !!state, failureCount: state?.failureCount ?? 0, lastOutcome };
}

function publishedDiscoveryStages(): PipelineStage[] {
  return [
    { $lookup: {
      from: NoteDiscoveryRun.collection.name,
      let: { run: '$runId', owner: '$userId', generation: '$generation' },
      pipeline: [{ $match: { status: 'completed', $expr: { $and: [
        { $eq: ['$_id', '$$run'] }, { $eq: ['$userId', '$$owner'] }, { $eq: ['$generation', '$$generation'] },
      ] } } }, { $project: { _id: 1 } }],
      as: 'published',
    } },
    { $match: { 'published.0': { $exists: true } } },
  ];
}

export async function listAgentResults(kind: ResultKind, page: number, owner?: string) {
  const limit = [{ $skip: (page - 1) * pageSize }, { $limit: pageSize + 1 }];
  const account = owner ? new Types.ObjectId(owner) : undefined;
  if (kind === 'discovery') {
    const rows = await NoteDiscovery.aggregate<{ id: Types.ObjectId; owner: Types.ObjectId; at: Date; status: string }>([
      { $match: account ? { userId: account } : {} },
      { $sort: { createdAt: -1, _id: -1 } },
      ...publishedDiscoveryStages(), ...limit,
      { $project: { _id: 0, id: '$_id', owner: '$userId', at: '$createdAt', status: 1 } },
    ]).option({ maxTimeMS: timeLimit });
    return pageOf(rows);
  }
  if (kind === 'current') {
    const rows = ProactiveQuestionState.find({
      ...(account ? { owner: account } : {}), automaticEnabled: true, 'question.expiresAt': { $gt: new Date() },
    }).select('owner question.id').sort({ 'question.id': -1, _id: -1 }).maxTimeMS(timeLimit).lean().cursor();
    const items = [];
    let skipped = (page - 1) * pageSize;
    try {
      for await (const row of rows) {
        const ownerId = String(row.owner);
        if (!await hasProactiveQuestionAccess(ownerId)) continue;
        const result = await visibleQuestion(ownerId);
        if (!result || result.question.id !== row.question?.id) continue;
        if (skipped > 0) { skipped--; continue; }
        items.push({ id: result.question.id, owner: row.owner, at: null, expiresAt: result.question.expiresAt, status: 'current' });
        if (items.length > pageSize) break;
      }
    } finally {
      await rows.close();
    }
    return pageOf(items);
  }
  const rows = await Chat.find({ sourceMode: 'proactive_question', ...(account ? { userId: account } : {}) })
    .select('_id userId createdAt').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize)
    .limit(pageSize + 1).maxTimeMS(timeLimit).lean();
  return pageOf(rows.map(row => ({ id: row._id, owner: row.userId, at: row.createdAt, status: 'answered' })));
}

export async function getAgentResultContent(kind: ResultKind, id: string, owner: string) {
  const unavailable = () => ErrorHandler.createNotFoundError('结果已失效或不可查看');
  const eligible = kind === 'discovery' ? isNoteDiscoveryAccessGranted : hasProactiveQuestionAccess;
  if (!(await eligible(owner)) || await isDiscoveryUserCleaningUp(owner)) throw unavailable();
  if (kind === 'discovery') {
    const doc = await NoteDiscovery.findOne({ _id: id, userId: owner })
      .select('userId runId generation title observation whyNow qualification suggestedAction draft evidence').lean();
    if (!doc || !(await canUseDiscovery(owner, doc))) throw unavailable();
    return { title: doc.title, paragraphs: [doc.observation, doc.whyNow, doc.qualification, doc.suggestedAction, doc.draft].filter(Boolean) };
  }
  if (kind === 'current') {
    const item = await visibleQuestion(owner);
    if (!item || item.question.id !== id) throw unavailable();
    const checked = item.question.checkedNoteVersions;
    return { title: item.question.text, paragraphs: [item.question.lead].filter(Boolean),
      ...(checked ? { checkedSourceCount: new Set(checked.map(source => source.split(':')[0])).size } : {}) };
  }
  const chat = await Chat.findOne({ _id: id, userId: owner, sourceMode: 'proactive_question' })
    .select('messages').slice('messages', 1).lean();
  const opening = chat?.messages[0];
  if (!opening || opening.role !== 'assistant') throw unavailable();
  return { title: '对话开场', paragraphs: [opening.content] };
}

export async function getAgentResultMetrics(agent: AgentKind) {
  const since = new Date(Date.now() - 7 * 86_400_000);
  if (agent === 'note_discovery') {
    const [counts] = await NoteDiscovery.aggregate<{ prepared: number; displayed: number; continued: number; saved: number }>([
      { $match: { $or: [{ createdAt: { $gte: since } }, { exposedAt: { $gte: since } }] } },
      ...publishedDiscoveryStages(),
      { $group: { _id: null,
        prepared: { $sum: { $cond: [{ $gte: ['$createdAt', since] }, 1, 0] } },
        displayed: { $sum: { $cond: [{ $gte: ['$exposedAt', since] }, 1, 0] } },
        continued: { $sum: { $cond: [{ $and: [{ $gte: ['$createdAt', since] }, { $ifNull: ['$sessionId', false] }] }, 1, 0] } },
        saved: { $sum: { $cond: [{ $and: [{ $gte: ['$createdAt', since] }, { $ifNull: ['$savedNoteId', false] }] }, 1, 0] } },
      } },
      { $project: { _id: 0 } },
    ]).option({ maxTimeMS: timeLimit });
    return counts ?? { prepared: 0, displayed: 0, continued: 0, saved: 0 };
  }
  const [counts] = await ProductEvent.aggregate<Record<string, number | null>>([
    { $match: { occurredAt: { $gte: since }, name: { $in: [
      'proactive_question_prepared', 'proactive_question_visit', 'proactive_question_answered', 'proactive_question_feedback',
    ] } } },
    { $group: { _id: null,
      prepared: { $sum: { $cond: [{ $eq: ['$properties.outcome', 'ready'] }, 1, 0] } },
      noResult: { $sum: { $cond: [{ $eq: ['$properties.outcome', 'no_result'] }, 1, 0] } },
      suppressed: { $sum: { $cond: [{ $eq: ['$properties.outcome', 'suppressed'] }, 1, 0] } },
      visits: { $sum: { $cond: [{ $eq: [{ $type: '$properties.ready' }, 'bool'] }, 1, 0] } },
      readyVisits: { $sum: { $cond: [{ $eq: ['$properties.ready', true] }, 1, 0] } },
      visitsWithoutMaterial: { $sum: { $cond: [{ $and: [
        { $eq: [{ $type: '$properties.ready' }, 'bool'] }, { $eq: ['$properties.hasMaterial', false] },
      ] }, 1, 0] } },
      displayed: { $sum: { $cond: [{ $eq: ['$properties.displayed', true] }, 1, 0] } },
      answered: { $sum: { $cond: [{ $eq: ['$name', 'proactive_question_answered'] }, 1, 0] } },
      corrected: { $sum: { $cond: [{ $eq: ['$properties.action', 'incorrect'] }, 1, 0] } },
      resolved: { $sum: { $cond: [{ $eq: ['$properties.action', 'resolved'] }, 1, 0] } },
      meanQueueMs: { $avg: '$properties.queueMs' },
      meanReadMs: { $avg: '$properties.readMs' },
    } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: timeLimit });
  const [cohort] = await ProductEvent.aggregate<{ exposedQuestions: number; answeredExposedQuestions: number }>([
    { $match: { occurredAt: { $gte: since }, name: 'proactive_question_visit',
      'properties.displayed': true, 'properties.questionId': { $type: 'string' } } },
    { $group: { _id: { owner: '$userId', questionId: '$properties.questionId' }, firstSeen: { $min: '$occurredAt' } } },
    { $lookup: {
      from: Chat.collection.name, let: { owner: '$_id.owner', questionId: '$_id.questionId', firstSeen: '$firstSeen' },
      pipeline: [{ $match: { sourceMode: 'proactive_question', $expr: { $and: [
        { $eq: ['$userId', '$$owner'] }, { $eq: ['$questionId', '$$questionId'] },
        { $gte: ['$createdAt', '$$firstSeen'] },
      ] } } }, { $limit: 1 }, { $project: { _id: 1 } }], as: 'answer',
    } },
    { $group: { _id: null, exposedQuestions: { $sum: 1 },
      answeredExposedQuestions: { $sum: { $size: '$answer' } } } },
    { $project: { _id: 0 } },
  ]).option({ maxTimeMS: timeLimit });
  return { ...counts, ...cohort };
}
