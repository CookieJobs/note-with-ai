import { z } from 'zod';
import { trackProductEventBestEffort } from '../services/productEventService';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import type { Request, Response } from 'express';
import { isObjectIdOrHexString } from 'mongoose';
import { hasProactiveQuestionAccess } from '../services/proactiveQuestionRollout';
import { visibleQuestion } from '../services/proactiveQuestionStore';
import { ResponseHandler, ErrorHandler } from '../utils/errorHandler';
import { UserValidator } from '../utils/userValidation';

export async function getCurrentProactiveQuestion(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = String((await UserValidator.authenticateUser(req))._id);
  if (!await hasProactiveQuestionAccess(owner)) {
    ResponseHandler.success(res, { experience: 'legacy', question: null });
    return;
  }
  const result = await visibleQuestion(owner);
  ResponseHandler.success(res, {
    experience: 'proactive',
    question: result ? {
      id: result.question.id,
      lead: result.question.lead,
      text: result.question.text,
      expiresAt: result.question.expiresAt,
      sourceNotes: Array.from(new Map(result.evidence.flatMap(source => source.sourceKind === 'note'
        ? [[source.noteId, { noteId: source.noteId, title: source.title, noteDate: source.noteDate }] as const]
        : [])).values()),
    } : null,
  });
}

export async function getProactiveQuestionEvidence(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = String((await UserValidator.authenticateUser(req))._id);
  if (!await hasProactiveQuestionAccess(owner) || !isObjectIdOrHexString(req.params.questionId)) {
    throw ErrorHandler.createNotFoundError('问题不可用');
  }
  const result = await visibleQuestion(owner);
  if (!result || result.question.id !== req.params.questionId) throw ErrorHandler.createNotFoundError('问题不可用');
  ResponseHandler.success(res, { whyNow: result.question.whyNow, sources: result.evidence });
}

export async function updateProactiveQuestionPreference(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const { automaticEnabled } = req.body ?? {};
  if (typeof automaticEnabled !== 'boolean') throw ErrorHandler.createValidationError('请选择是否开启主动提问');
  await ProactiveQuestionState.updateOne({ owner }, { $setOnInsert: { owner } }, { upsert: true });
  await ProactiveQuestionState.updateOne({ owner, automaticEnabled: { $ne: automaticEnabled } }, {
    $set: { automaticEnabled, inputHash: null },
    $inc: { epoch: 1 },
    $unset: { lease: 1, question: 1, dueAt: 1 },
  });
  ResponseHandler.success(res, { automaticEnabled });
}

async function requireParticipant(req: Request) {
  const owner = String((await UserValidator.authenticateUser(req))._id);
  if (!await hasProactiveQuestionAccess(owner) || await isDiscoveryUserCleaningUp(owner)) {
    throw ErrorHandler.createNotFoundError('主动提问不可用');
  }
  return owner;
}

export async function submitProactiveQuestionFeedback(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const { questionId } = req.params;
  const { action, requestId } = req.body ?? {};
  if (!isObjectIdOrHexString(questionId) || !['skip', 'incorrect', 'resolved'].includes(action)
      || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 150) {
    throw ErrorHandler.createValidationError('无效的反馈');
  }
  const previous = await ProactiveQuestionState.findOne({ owner, feedback: { $elemMatch: { requestId } } }).lean();
  if (previous) {
    if (!previous.feedback.some(item => item.requestId === requestId && item.questionId === questionId && item.action === action)) {
      throw ErrorHandler.createValidationError('此请求已用于其他反馈');
    }
    ResponseHandler.success(res, {});
    return;
  }
  const result = await visibleQuestion(owner);
  if (!result || result.question.id !== questionId) throw ErrorHandler.createNotFoundError('问题不可用');
  const now = new Date();
  const updated = await ProactiveQuestionState.updateOne({
    owner, automaticEnabled: true, 'question.id': questionId, 'feedback.requestId': { $ne: requestId },
    $or: [{ answerLease: null }, { 'answerLease.expiresAt': { $lte: now } }],
  }, {
    $push: { feedback: { questionId, action, requestId, topicKey: result.question.topicKey, angle: result.question.angle, createdAt: now } },
    $unset: { question: 1 },
    $inc: { changedVersion: 1 },
    $set: { dueAt: new Date(now.getTime() + 120_000) },
  });
  if (!updated.modifiedCount) throw ErrorHandler.createValidationError('当前问题正在更新，请重试');
  trackProductEventBestEffort({ userId: owner, name: 'proactive_question_feedback', source: 'server', properties: { action } });
  ResponseHandler.success(res, {});
}

export async function getProactiveQuestionPreferences(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = await requireParticipant(req);
  const state = await ProactiveQuestionState.findOne({ owner }, { automaticEnabled: 1, feedback: 1 }).lean();
  ResponseHandler.success(res, {
    automaticEnabled: state?.automaticEnabled ?? true,
    feedback: (state?.feedback ?? []).filter(item => !item.revokedAt).map(item => ({
      id: String(item._id), action: item.action, topicKey: item.topicKey,
    })),
  });
}

export async function revokeProactiveQuestionFeedback(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const { feedbackId } = req.params;
  if (!isObjectIdOrHexString(feedbackId)) throw ErrorHandler.createNotFoundError('反馈不可用');
  const now = new Date();
  await ProactiveQuestionState.updateOne({
    owner, feedback: { $elemMatch: { _id: feedbackId, revokedAt: null } },
  }, {
    $set: { 'feedback.$.revokedAt': now, dueAt: new Date(now.getTime() + 120_000) },
    $inc: { changedVersion: 1 },
  });
  ResponseHandler.success(res, {});
}


const visitSchema = z.strictObject({ visitId: z.uuid(), displayed: z.boolean(), readMs: z.number().min(0).max(120_000) });

export async function recordProactiveQuestionVisit(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const visit = visitSchema.safeParse(req.body);
  if (!visit.success) throw ErrorHandler.createValidationError('无效的展示记录');
  const state = await ProactiveQuestionState.findOne({ owner }).select('inputHash').lean();
  trackProductEventBestEffort({ userId: owner, name: 'proactive_question_visit', source: 'web',
    properties: { ...visit.data, hasMaterial: Boolean(state?.inputHash) } });
  ResponseHandler.success(res, {});
}
