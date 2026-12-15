import { z } from 'zod';
import ProductEvent, { PRODUCT_EVENT_NAMES, type ProductEventName } from '../models/ProductEvent';
import { logger } from '../utils/logger';

const stringProperty = z.string().max(100);
const propertySchemas = {
  user_registered: z.object({}).strict(),
  user_active_day: z.object({}).strict(),
  note_created: z.object({}).strict(),
  note_imported: z.object({}).strict(),
  chat_turn_committed: z.object({}).strict(),
  association_opened: z.object({ surface: z.enum(['notes', 'chat']) }).strict(),
  feedback_submitted: z.object({}).strict(),
  proactive_question_visit: z.object({ visitId: z.uuid(), displayed: z.boolean(), ready: z.boolean().optional(), questionId: z.string().regex(/^[a-f\d]{24}$/i).optional(), hasMaterial: z.boolean(), readMs: z.number().nonnegative() }).strict(),
  proactive_question_prepared: z.object({
    outcome: z.enum(['ready', 'no_result', 'suppressed']),
    reason: z.enum(['thin_evidence', 'already_answered', 'duplicate', 'unsupported_relation',
      'context_limit', 'tool_limit', 'invalid_response', 'unread_evidence', 'unchecked_search', 'prior_feedback', 'recent_duplicate']).optional(),
    queueMs: z.number().nonnegative(),
  }).strict(),
  proactive_question_feedback: z.object({ action: z.enum(['skip', 'replace', 'incorrect', 'resolved']) }).strict(),
  proactive_question_answered: z.object({}).strict(),
} as const;

const eventSchema = z.object({
  name: z.enum(PRODUCT_EVENT_NAMES),
  userId: z.string().min(1),
  source: z.enum(['server', 'web']),
  properties: z.record(z.string(), z.union([stringProperty, z.number(), z.boolean(), z.null()])),
  occurredAt: z.date().optional(),
}).strict();

export type ProductEventInput = {
  name: ProductEventName;
  userId: string;
  source: 'server' | 'web';
  properties: Record<string, string | number | boolean | null>;
  occurredAt?: Date;
};

function shanghaiDayKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  return `${read('year')}-${read('month')}-${read('day')}`;
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'PRODUCT_EVENT_WRITE_FAILED';
}

export class ProductEventService {
  static async trackProductEvent(input: ProductEventInput): Promise<void> {
    const parsed = eventSchema.parse(input);
    const properties = propertySchemas[parsed.name].parse(parsed.properties);
    const occurredAt = parsed.occurredAt ?? new Date();
    const document = { ...parsed, properties, occurredAt, dayKey: shanghaiDayKey(occurredAt) };
    if (parsed.name === 'proactive_question_visit') {
      await ProductEvent.updateOne({ name: parsed.name, userId: parsed.userId, 'properties.visitId': parsed.properties.visitId },
        { $setOnInsert: document }, { upsert: true });
      return;
    }
    await ProductEvent.create(document);
  }

  static trackProductEventBestEffort(input: ProductEventInput): void {
    void this.trackProductEvent(input).catch((error: unknown) => {
      logger.warn('产品事件写入失败', { eventName: input.name, userId: input.userId, errorCode: errorCode(error) });
    });
  }

  static trackActiveDay(userId: string, occurredAt = new Date()): void {
    const dayKey = shanghaiDayKey(occurredAt);
    void ProductEvent.updateOne(
      { name: 'user_active_day', userId, dayKey },
      { $setOnInsert: { name: 'user_active_day', userId, dayKey, source: 'server', properties: {}, occurredAt } },
      { upsert: true },
    ).catch((error: unknown) => {
      logger.warn('产品事件写入失败', { eventName: 'user_active_day', userId, errorCode: errorCode(error) });
    });
  }

  static async recordWebEvent(userId: string, name: ProductEventName, properties: Record<string, string | number | boolean | null>): Promise<void> {
    if (name !== 'association_opened') throw new Error('不允许上报该事件');
    await this.trackProductEvent({ name, userId, source: 'web', properties });
  }
}

export const trackProductEvent = ProductEventService.trackProductEvent.bind(ProductEventService);
export const trackProductEventBestEffort = ProductEventService.trackProductEventBestEffort.bind(ProductEventService);
export const trackActiveDay = ProductEventService.trackActiveDay.bind(ProductEventService);
