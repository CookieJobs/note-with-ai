import { z } from 'zod';
import Chat from '../models/Chat';
import { chatService } from '../services/chatService';
import { trackProductEventBestEffort } from '../services/productEventService';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { isDiscoveryUserCleaningUp } from '../models/NoteDiscoveryCleanup';
import type { Request, Response } from 'express';
import { isObjectIdOrHexString } from 'mongoose';
import { hasProactiveQuestionAccess } from '../services/proactiveQuestionRollout';
import { ensureProactiveQuestionState, normalizeProactiveQuestionTopic, PROACTIVE_QUESTION_DEBOUNCE_MS, questionInventoryFence,
  readQuestionInventory, savedTextQuestion, validateQuestionInventory, validateStoredQuestion, visibleQuestion, visibleQuestions,
  writeQuestionInventory, type PreparedQuestion } from '../services/proactiveQuestionStore';
import { ResponseHandler, ErrorHandler } from '../utils/errorHandler';
import { UserValidator } from '../utils/userValidation';
import { resolveProactiveQuestionEvidence } from '../services/proactiveQuestionEvidence';

type ReplacementSlot = { requestId: string; question?: PreparedQuestion };
type QuestionEvidence = Awaited<ReturnType<typeof resolveProactiveQuestionEvidence>>['evidence'];
const feedbackAction = z.enum(['replace', 'incorrect', 'resolved']);

function questionProjection(question: PreparedQuestion, evidence: QuestionEvidence) {
  return {
    id: question.id, lead: question.lead, text: question.text, expiresAt: question.expiresAt,
    ...(question.savedTextOnly ? { savedTextOnly: true } : {}),
    sourceNotes: Array.from(new Map(evidence.flatMap(source => source.sourceKind === 'note'
      ? [[source.noteId, { noteId: source.noteId, title: source.title, noteDate: source.noteDate }] as const]
      : [])).values()),
  };
}

async function questionListProjection(owner: string) {
  const questions = (await visibleQuestions(owner)).map(({ question, evidence }) => questionProjection(question, evidence));
  return { question: questions[0] ?? null, questions };
}

async function readReplacement(owner: string, includeLegacySwap = false) {
  if (await isDiscoveryUserCleaningUp(owner)) return null;
  const state = await ProactiveQuestionState.findOne({ owner, automaticEnabled: true })
    .select('replacement').slice('feedback', -1).lean();
  const feedback = state?.feedback ?? [];
  const latest = feedback[feedback.length - 1];
  const action = feedbackAction.safeParse(latest?.action);
  if (!latest || !action.success || latest.revokedAt || !latest.requestId || (action.data === 'replace' && !includeLegacySwap)) return null;
  const slot = state?.replacement as ReplacementSlot | undefined;
  if (!slot || slot.requestId !== latest.requestId) {
    if (latest.recoverableReplacement) return null;
    const saved = savedTextQuestion(latest, new Date());
    return { requestId: latest.requestId, action: action.data, text: saved?.text, savedTextOnly: true,
      canRestore: !!saved && !!await validateStoredQuestion(owner, saved, new Date()),
    };
  }
  const valid = slot.question && await validateStoredQuestion(owner, slot.question, new Date());
  return { requestId: slot.requestId, action: action.data,
    ...(valid ? { text: slot.question?.text, lead: slot.question?.lead, ...(slot.question?.savedTextOnly ? { savedTextOnly: true } : {}) } : {}),
    canRestore: !!valid,
  };
}


export async function getCurrentProactiveQuestion(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = String((await UserValidator.authenticateUser(req))._id);
  if (!await hasProactiveQuestionAccess(owner)) {
    ResponseHandler.success(res, { experience: 'legacy', question: null });
    return;
  }
  const [visible, replacement] = await Promise.all([questionListProjection(owner), readReplacement(owner)]);
  ResponseHandler.success(res, {
    experience: 'proactive',
    ...visible,
    ...(replacement ? { replacement } : {}),
  });
}

export async function getProactiveQuestionAnswerStatus(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = String((await UserValidator.authenticateUser(req))._id);
  const { questionId } = req.params;
  const requestId = z.string().trim().min(1).max(150).safeParse(req.query.requestId);
  if (!isObjectIdOrHexString(questionId) || !requestId.success) {
    throw ErrorHandler.createValidationError('无效的首答请求');
  }

  const chat = await Chat.findOne({ userId: owner, questionId, sourceMode: 'proactive_question' })
    .select('+questionRequestId').lean();
  if (chat) {
    const sessionId = String(chat._id);
    if (chat.questionRequestId !== requestId.data) {
      ResponseHandler.success(res, { status: 'conflict', sessionId });
      return;
    }
    const { questionRequestId: _requestId, ...record } = chat;
    ResponseHandler.success(res, { status: 'committed', session: { ...chatService.formatSession(record as Parameters<typeof chatService.formatSession>[0]), id: sessionId } });
    return;
  }
  const pending = await ProactiveQuestionState.exists({ owner, 'answerLease.questionId': questionId,
    'answerLease.expiresAt': { $gt: new Date() } });
  ResponseHandler.success(res, { status: pending ? 'pending' : 'uncommitted' });
}

export async function getProactiveQuestionEvidence(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = String((await UserValidator.authenticateUser(req))._id);
  if (!await hasProactiveQuestionAccess(owner) || !isObjectIdOrHexString(req.params.questionId)) {
    throw ErrorHandler.createNotFoundError('问题不可用');
  }
  const result = await visibleQuestion(owner, req.params.questionId);
  if (!result) throw ErrorHandler.createNotFoundError('问题不可用');
  ResponseHandler.success(res, { whyNow: result.question.whyNow, sources: result.evidence });
}

export async function updateProactiveQuestionPreference(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const { automaticEnabled } = req.body ?? {};
  if (typeof automaticEnabled !== 'boolean') throw ErrorHandler.createValidationError('请选择是否开启主动提问');
  await ensureProactiveQuestionState(owner);
  await ProactiveQuestionState.updateOne({ owner, automaticEnabled: { $ne: automaticEnabled } }, {
    $set: { automaticEnabled, inputHash: null, preparedQuestions: [] },
    $inc: { epoch: 1 },
    $unset: { lease: 1, question: 1, dueAt: 1, replacement: 1, spareQuestion: 1, refillForQuestionId: 1 },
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
  const { requestId } = req.body ?? {};
  const parsedAction = feedbackAction.safeParse(req.body?.action);
  if (!isObjectIdOrHexString(questionId) || !parsedAction.success
      || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 150) {
    throw ErrorHandler.createValidationError('无效的反馈');
  }
  const action = parsedAction.data;
  const responseData = async () => {
    const [visible, replacement] = await Promise.all([questionListProjection(owner), readReplacement(owner, action === 'replace')]);
    return { ...visible, ...(replacement?.requestId === requestId ? { replacement } : {}) };
  };
  const replay = async () => {
    const previous = await ProactiveQuestionState.findOne({ owner, feedback: { $elemMatch: { requestId } } }).lean();
    if (!previous) return false;
    if (!previous.feedback.some(item => item.requestId === requestId && item.questionId === questionId && item.action === action)) {
      throw ErrorHandler.createValidationError('此请求已用于其他反馈');
    }
    return true;
  };
  if (await replay()) {
    ResponseHandler.success(res, await responseData());
    return;
  }
  const result = await visibleQuestion(owner, questionId);
  if (!result) {
    if (!await replay()) throw ErrorHandler.createNotFoundError('问题不可用');
    ResponseHandler.success(res, await responseData());
    return;
  }
  const remaining = result.questions.filter(item => item.question.id !== questionId).map(item => item.question);
  const now = new Date();
  const updated = await ProactiveQuestionState.updateOne({
    owner, ...questionInventoryFence(result.state), 'feedback.requestId': { $ne: requestId },
    $or: [{ 'answerLease.questionId': { $ne: questionId } }, { 'answerLease.expiresAt': { $lte: now } }],
  }, {
    $push: {
      feedback: { questionId, action, requestId, recoverableReplacement: true, topicKey: result.question.topicKey, questionText: result.question.text, angle: result.question.angle, createdAt: now },
    },
    $unset: { spareQuestion: 1, refillForQuestionId: 1 },
    $inc: { changedVersion: 1, questionSetVersion: 1 },
    $set: { dueAt: new Date(now.getTime() + PROACTIVE_QUESTION_DEBOUNCE_MS),
      replacement: { requestId, question: result.question, browse: false },
      ...writeQuestionInventory(remaining),
    },
  });
  if (updated.modifiedCount) {
    trackProductEventBestEffort({ userId: owner, name: 'proactive_question_feedback', source: 'server', properties: { action } });
  } else if (!await replay()) {
    throw ErrorHandler.createValidationError('当前问题正在更新，请重试');
  }
  ResponseHandler.success(res, await responseData());
}

export async function restoreProactiveQuestion(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = await requireParticipant(req);
  const input = z.strictObject({ requestId: z.string().trim().min(1).max(150) }).safeParse(req.body);
  if (!input.success) throw ErrorHandler.createValidationError('无效的恢复请求');
  const { requestId } = input.data;
  const unavailable = () => ErrorHandler.createNotFoundError('原题已不可用');
  const state = await readQuestionInventory(owner);
  const slot = state?.replacement as ReplacementSlot | undefined;
  const latest = state?.feedback?.[0];
  const now = new Date();
  const action = feedbackAction.safeParse(latest?.action);
  const matches = action.success && latest?.requestId === requestId && !latest.revokedAt;
  const legacy = matches && !slot && !latest.recoverableReplacement;
  const original = matches && slot?.requestId === requestId ? slot.question : legacy ? savedTextQuestion(latest, now) : null;
  if (!state || !original) {
    // A response can be lost after the restore commits. Replay only that same restored slot.
    const replay = await ProactiveQuestionState.findOne({ owner, feedback: { $elemMatch: { requestId, restoredAt: { $type: 'date' } } } },
      { feedback: { $elemMatch: { requestId } } }).lean();
    const active = replay?.feedback[0]?.questionId && await visibleQuestion(owner, replay.feedback[0].questionId);
    if (!active) throw unavailable();
    ResponseHandler.success(res, { questions: active.questions.map(item => questionProjection(item.question, item.evidence)),
      question: questionProjection(active.question, active.evidence) });
    return;
  }
  const valid = await validateStoredQuestion(owner, original, now);
  if (!valid) throw unavailable();
  const topic = normalizeProactiveQuestionTopic(original.topicKey);
  const others = (await validateQuestionInventory(owner, state, now)).filter(item =>
    item.question.id !== original.id && normalizeProactiveQuestionTopic(item.question.topicKey) !== topic);
  const questions = [original, ...others.map(item => item.question)];
  const restored = await ProactiveQuestionState.updateOne({
    owner, ...questionInventoryFence(state),
    ...(legacy ? { replacement: null } : { 'replacement.requestId': requestId, 'replacement.question.expiresAt': { $gt: now } }),
    feedback: { $elemMatch: { requestId, action: action.data, revokedAt: null } },
    $or: [{ 'answerLease.questionId': { $ne: original.id } }, { 'answerLease.expiresAt': { $lte: now } }],
  }, {
    $set: { ...writeQuestionInventory(questions), 'feedback.$.questionId': original.id, 'feedback.$.revokedAt': now, 'feedback.$.restoredAt': now,
    },
    $unset: { replacement: 1, lease: 1, spareQuestion: 1 },
    $inc: { changedVersion: 1, questionSetVersion: 1 },
  });
  if (!restored.modifiedCount) throw ErrorHandler.createValidationError('题目正在更新，请重试。');
  ResponseHandler.success(res, { ...await questionListProjection(owner), question: questionProjection(original, valid.evidence) });
}

export async function getProactiveQuestionPreferences(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const owner = await requireParticipant(req);
  const state = await ProactiveQuestionState.findOne({ owner }, { automaticEnabled: 1, feedback: 1 }).lean();
  ResponseHandler.success(res, {
    automaticEnabled: state?.automaticEnabled ?? true,
    feedback: (state?.feedback ?? []).filter(item => !item.revokedAt).map(item => ({
      id: String(item._id), action: item.action, questionText: item.questionText, createdAt: item.createdAt,
    })),
  });
}

export async function revokeProactiveQuestionFeedback(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const { feedbackId } = req.params;
  if (!isObjectIdOrHexString(feedbackId)) throw ErrorHandler.createNotFoundError('反馈不可用');
  const now = new Date();
  const update = await ProactiveQuestionState.updateOne({
    owner, feedback: { $elemMatch: { _id: feedbackId, revokedAt: null } },
  }, {
    $set: { 'feedback.$.revokedAt': now, dueAt: new Date(now.getTime() + 120_000) },
    $inc: { changedVersion: 1 },
  });
  if (!update.matchedCount && !await ProactiveQuestionState.exists({ owner, 'feedback._id': feedbackId })) {
    throw ErrorHandler.createNotFoundError('反馈不可用');
  }
  ResponseHandler.success(res, {});
}


const visitSchema = z.strictObject({
  visitId: z.uuid(), displayed: z.boolean(), ready: z.boolean().optional(),
  questionId: z.string().regex(/^[a-f\d]{24}$/i).optional(), readMs: z.number().min(0).max(120_000),
}).refine(visit => (!visit.displayed || visit.ready !== false) && (!visit.questionId || visit.displayed));

export async function recordProactiveQuestionVisit(req: Request, res: Response) {
  const owner = await requireParticipant(req);
  const visit = visitSchema.safeParse(req.body);
  if (!visit.success) throw ErrorHandler.createValidationError('无效的展示记录');
  if (visit.data.questionId && !await visibleQuestion(owner, visit.data.questionId)
    && !await Chat.exists({ userId: owner, questionId: visit.data.questionId, sourceMode: 'proactive_question' })) {
    throw ErrorHandler.createNotFoundError('问题不可用');
  }
  const state = await ProactiveQuestionState.findOne({ owner }).select('inputHash').lean();
  trackProductEventBestEffort({ userId: owner, name: 'proactive_question_visit', source: 'web',
    properties: { ...visit.data, hasMaterial: Boolean(state?.inputHash) } });
  ResponseHandler.success(res, {});
}
