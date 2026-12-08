import { Schema, model } from 'mongoose';

const evidenceSchema = new Schema({
  noteId: { type: String, required: true },
  revision: { type: Number, required: true },
  excerpt: { type: String, required: true },
}, { _id: false });

const questionSchema = new Schema({
  id: { type: String, required: true },
  lead: String,
  savedTextOnly: Boolean,
  text: { type: String, required: true },
  whyNow: { type: String, required: true },
  topicKey: { type: String, required: true },
  angle: { type: String, required: true },
  evidence: { type: [evidenceSchema], required: true },
  expiresAt: { type: Date, required: true },
  answerEvidence: { type: [new Schema({
    sessionId: { type: String, required: true },
    messageId: { type: String, required: true },
    excerpt: { type: String, required: true },
  }, { _id: false })], default: undefined },
  checkedNoteVersions: { type: [String], default: undefined },
}, { _id: false });

const schema = new Schema({
  owner: { type: Schema.Types.ObjectId, required: true, unique: true },
  automaticEnabled: { type: Boolean, default: true, required: true },
  epoch: { type: Number, default: 0, required: true },
  changedVersion: { type: Number, default: 0, required: true },
  scannedVersion: { type: Number, default: 0, required: true },
  dueAt: Date,
  lastOutcome: { type: String, enum: ['ready', 'no_result', 'failed'] },
  deferredReason: { type: String, enum: ['provider_unavailable', 'daily_limit', 'budget_exhausted', 'billing_changed'] },
  failureCount: { type: Number, default: 0 },
  inputHash: { type: String, default: null },
  inputHashVersion: Number,
  probeAfter: Date,
  lease: new Schema({
    token: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  }, { _id: false }),
  // Keep the ordered questions and their version fence together for atomic updates.
  question: questionSchema,
  preparedQuestions: { type: [questionSchema], default: undefined },
  questionSetVersion: Number,
  spareQuestion: questionSchema,
  refillForQuestionId: String,
  archiveCursor: String,
  replacement: new Schema({
    requestId: { type: String, required: true },
    question: questionSchema,
    browse: Boolean,
  }, { _id: false }),
  recentTopics: { type: [new Schema({ topicKey: String, angle: String, publishedAt: Date }, { _id: false })], default: [] },
  answerLease: new Schema({
    questionId: String, token: String, expiresAt: Date,
  }, { _id: false }),
  feedback: { type: [new Schema({
    questionId: String, topicKey: String, questionText: String, angle: String, action: String,
    requestId: String, createdAt: Date, revokedAt: Date, recoverableReplacement: Boolean, restoredAt: Date,
  })], default: [] },
}, { versionKey: false });

schema.index({ automaticEnabled: 1, dueAt: 1 });
schema.index({ owner: 1, 'question.evidence.noteId': 1 });
schema.index({ 'question.id': -1, _id: -1 });
schema.index({ owner: 1, 'question.answerEvidence.sessionId': 1 });

export const ProactiveQuestionState = model('ProactiveQuestionState', schema);

const sweepSchema = new Schema({
  _id: String,
  after: Schema.Types.ObjectId,
  revision: Number,
}, { versionKey: false });

export const ProactiveQuestionSweep = model('ProactiveQuestionSweep', sweepSchema);
