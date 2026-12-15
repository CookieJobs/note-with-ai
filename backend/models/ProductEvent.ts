import mongoose from 'mongoose';

export const PRODUCT_EVENT_NAMES = [
  'user_registered',
  'user_active_day',
  'note_created',
  'note_imported',
  'chat_turn_committed',
  'association_opened',
  'feedback_submitted',
  'proactive_question_visit',
  'proactive_question_prepared',
  'proactive_question_feedback',
  'proactive_question_answered',
] as const;

export type ProductEventName = typeof PRODUCT_EVENT_NAMES[number];

const ProductEventSchema = new mongoose.Schema({
  name: { type: String, required: true, enum: PRODUCT_EVENT_NAMES },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  occurredAt: { type: Date, required: true, default: Date.now },
  dayKey: { type: String, required: true },
  source: { type: String, required: true, enum: ['server', 'web'] },
  properties: { type: mongoose.Schema.Types.Mixed, required: true, default: {} },
}, { versionKey: false });

ProductEventSchema.index({ name: 1, userId: 1, dayKey: 1 }, { unique: true, partialFilterExpression: { name: 'user_active_day' } });
ProductEventSchema.index({ name: 1, userId: 1, 'properties.visitId': 1 }, {
  unique: true, partialFilterExpression: { name: 'proactive_question_visit' },
});
ProductEventSchema.index({ name: 1, occurredAt: 1 });
ProductEventSchema.index({ userId: 1, occurredAt: 1 });
ProductEventSchema.index({ occurredAt: 1 }, { expireAfterSeconds: 400 * 24 * 60 * 60 });

const ProductEvent = mongoose.models.ProductEvent || mongoose.model('ProductEvent', ProductEventSchema);
export default ProductEvent;
