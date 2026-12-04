import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';
import { config } from '../config';
import { noteDiscoveryWorker } from '../services/noteDiscoveryWorker';
import { tickProactiveQuestions } from '../services/proactiveQuestionRuntime';
import { recordAgentLoopProgress, recordProactiveQuestionWorkerHeartbeat } from '../services/proactiveQuestionRollout';
import logger from '../utils/logger';

export async function runNoteDiscoveryWorker(signal: AbortSignal): Promise<void> {
  await mongoose.connect(config.MONGODB_URI);
  async function poll(tick: (signal: AbortSignal) => Promise<unknown>, code: string) {
    while (!signal.aborted) {
      try { await tick(signal); }
      catch { logger.error('Background worker cycle failed', { code }); }
      if (signal.aborted) break;
      try { await delay(5000, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
  const observe = (loop: Parameters<typeof recordAgentLoopProgress>[0], tick: (s: AbortSignal) => Promise<unknown>) =>
    async (s: AbortSignal) => {
      await recordAgentLoopProgress(loop, 'startedAt').catch(() => {});
      try {
        await tick(s);
        await recordAgentLoopProgress(loop, 'completedAt').catch(() => {});
      } catch (error) {
        await recordAgentLoopProgress(loop, 'failedAt').catch(() => {});
        throw error;
      }
    };
  try {
    await Promise.all([
      poll(observe('noteDiscoveryLoop', s => noteDiscoveryWorker.tick(s)), 'DISCOVERY_WORKER_CYCLE_FAILED'),
      poll(() => recordProactiveQuestionWorkerHeartbeat(), 'PROACTIVE_QUESTION_HEARTBEAT_FAILED'),
      poll(observe('proactiveQuestionLoop', tickProactiveQuestions), 'PROACTIVE_QUESTION_CYCLE_FAILED'),
    ]);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  runNoteDiscoveryWorker(controller.signal).catch(() => {
    logger.error('Note discovery worker stopped', { code: 'DISCOVERY_WORKER_FATAL' });
    process.exitCode = 1;
  });
}
