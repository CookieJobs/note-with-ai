import { isObjectIdOrHexString, model, Schema, Types } from 'mongoose';
import { config } from '../config';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import User from '../models/User';
import { ErrorHandler } from '../utils/errorHandler';
import { getNoteDiscoveryEnvironment } from './noteDiscoveryEnvironment';

const loopSchema = new Schema({
  startedAt: Date,
  completedAt: Date,
  failedAt: Date,
}, { _id: false });

const settings = model('ProactiveQuestionRollout', new Schema({
  _id: String,
  enabled: Boolean,
  revision: Number,
  workerSeenAt: Date,
  noteDiscoveryLoop: loopSchema,
  proactiveQuestionLoop: loopSchema,
}, { versionKey: false }));
const singleton = 'proactive-question';
const writeConcern = { w: 'majority' as const, j: true };

export async function getProactiveQuestionRollout() {
  const row = await settings.findById(singleton).lean();
  return {
    enabled: row?.enabled ?? config.PROACTIVE_QUESTION_ENABLED,
    revision: row?.revision ?? 0,
    workerSeenAt: row?.workerSeenAt ?? null,
    noteDiscoveryLoop: row?.noteDiscoveryLoop ?? null,
    proactiveQuestionLoop: row?.proactiveQuestionLoop ?? null,
  };
}

export async function getAdminProactiveQuestionStatus(now = new Date()) {
  const [rollout, billing] = await Promise.all([getProactiveQuestionRollout(), getNoteDiscoveryEnvironment()]);
  return {
    enabled: rollout.enabled,
    billingReady: config.AGENT_USAGE_LIMITS_DISABLED || billing.runnable,
    workerOnline: !!rollout.workerSeenAt && now.getTime() - rollout.workerSeenAt.getTime() < 60_000,
    workerSeenAt: rollout.workerSeenAt,
  };
}

export async function setAdminProactiveQuestionEnabled(enabled: boolean) {
  if (enabled && !config.AGENT_USAGE_LIMITS_DISABLED && !(await getNoteDiscoveryEnvironment()).runnable) {
    throw ErrorHandler.createValidationError('请先开启笔记发现的共享计费环境');
  }
  await settings.updateOne({ _id: singleton }, { $set: { enabled }, $inc: { revision: 1 } },
    { upsert: true, writeConcern });
  return getAdminProactiveQuestionStatus();
}

export async function recordAgentLoopProgress(
  loop: 'noteDiscoveryLoop' | 'proactiveQuestionLoop',
  field: 'startedAt' | 'completedAt' | 'failedAt',
) {
  await settings.updateOne({ _id: singleton }, { $max: { [`${loop}.${field}`]: new Date() } }, { upsert: true });
}

export async function recordProactiveQuestionWorkerHeartbeat() {
  await settings.updateOne({ _id: singleton }, { $max: { workerSeenAt: new Date() } }, { upsert: true });
}

export const proactiveQuestionAccountFilter = () => ({
  isActive: { $ne: false },
  $or: [
    { proactiveQuestionAccess: true },
    { proactiveQuestionAccess: null, _id: { $in: config.PROACTIVE_QUESTION_ACCOUNT_IDS.map(id => new Types.ObjectId(id)) } },
  ],
});

export async function hasProactiveQuestionAccess(id: string) {
  return isObjectIdOrHexString(id) && !!await User.exists({ ...proactiveQuestionAccountFilter(), _id: id });
}

export async function findProactiveQuestionAccounts(limit: number, after?: Types.ObjectId | null) {
  return User.find({ ...proactiveQuestionAccountFilter(), ...(after ? { _id: { $gt: after } } : {}) })
    .sort({ _id: 1 }).limit(limit).select('_id').lean<{ _id: Types.ObjectId }[]>();
}

export async function getAdminProactiveQuestionAccess(id: string) {
  if (!isObjectIdOrHexString(id)) throw ErrorHandler.createNotFoundError('用户不存在');
  const user = await User.findById(id).select('+proactiveQuestionAccess').lean<{ proactiveQuestionAccess?: boolean | null } | null>();
  if (!user) throw ErrorHandler.createNotFoundError('用户不存在');
  return { granted: user.proactiveQuestionAccess ?? config.PROACTIVE_QUESTION_ACCOUNT_IDS.includes(id.toLowerCase()) };
}

export async function setAdminProactiveQuestionAccess(id: string, granted: boolean) {
  if (!isObjectIdOrHexString(id)) throw ErrorHandler.createNotFoundError('用户不存在');
  const result = await User.updateOne({ _id: id, ...(granted ? { isActive: { $ne: false } } : {}) },
    { $set: { proactiveQuestionAccess: granted } }, { writeConcern });
  if (!result.matchedCount) {
    if (granted && await User.exists({ _id: id, isActive: false })) {
      throw ErrorHandler.createValidationError('请先恢复该用户，再开放主动提问试用');
    }
    throw ErrorHandler.createNotFoundError('用户不存在');
  }
  if (!granted) await ProactiveQuestionState.updateOne({ owner: id }, {
    $inc: { epoch: 1 },
    $set: { inputHash: null, preparedQuestions: [] },
    $unset: { lease: 1, answerLease: 1, question: 1, replacement: 1, spareQuestion: 1, refillForQuestionId: 1, dueAt: 1 },
  }, { writeConcern });
  return { granted };
}
