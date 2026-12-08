import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { Types } from 'mongoose';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

test('Admin batches Agent access and audits private result review', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const { default: User } = await import('../models/User');
    const { Note } = await import('../models/Note');
    const { ProactiveQuestionState } = await import('../models/ProactiveQuestionState');
    const { default: Chat } = await import('../models/Chat');
    const { default: NoteDiscovery } = await import('../models/NoteDiscovery');
    const { default: NoteDiscoveryRun, ProactiveQuestionRun } = await import('../models/NoteDiscoveryRun');
    const { AdminAccount } = await import('../models/AdminAccount');
    const { AdminAuditLog } = await import('../models/AdminAuditLog');
    const { signAdminToken } = await import('../utils/adminJwt');
    const { adminNoStore } = await import('../middleware/adminAuth');
    const { globalErrorHandler } = await import('../utils/errorHandler');
    const { default: routes } = await import('../routes/admin/ai');
    const { recordAgentLoopProgress, recordProactiveQuestionWorkerHeartbeat } = await import('../services/proactiveQuestionRollout');
    const owner = new Types.ObjectId();
    const operator = new Types.ObjectId();
    const uid = new Types.ObjectId();
    const second = new Types.ObjectId();
    const disabled = new Types.ObjectId();
    const roles = { owner, operator };
    await AdminAccount.collection.insertMany(Object.entries(roles).map(([role, _id]) => ({
      _id, email: role + '@example.invalid', role, isActive: true, tokenVersion: 0,
    })));
    await User.collection.insertMany([uid, second, disabled].map((_id, index) => ({
      _id, email: `private${index}@example.invalid`, username: `tester${index}`, isActive: index !== 2,
    })));
    const app = express().use(express.json(), cookieParser(), adminNoStore).use(routes).use(globalErrorHandler);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}/agents`;
      async function request(path: string, role: keyof typeof roles, payload?: unknown, origin = 'http://localhost:3000') {
        const tag = signAdminToken({ typ: 'admin', adminId: String(roles[role]), role, tokenVersion: 0 });
        const response = await fetch(base + path, {
          method: payload ? 'POST' : 'GET', headers: { cookie: 'nwai_admin_session=' + tag, origin, 'Content-Type': 'application/json' },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return { status: response.status, data: (await response.json()).data };
      }
      const reason = '验证管理员试用与结果抽查';
      const batch = { agents: ['proactive_question', 'note_discovery'], users: [uid, second, disabled, uid], granted: true, reason };
      assert.equal((await request('/access', 'operator', { ...batch, enable: true })).status, 403);
      assert.equal((await request('/access', 'owner', batch, 'https://invalid.example')).status, 403);
      const first = await request('/access', 'operator', batch);
      assert.equal(first.status, 200);
      assert.equal(first.data.items.filter((item: {outcome: string}) => item.outcome === 'updated').length, 4);
      assert.equal(first.data.items.filter((item: {outcome: string}) => item.outcome === 'failed').length, 2);
      const retried = await request('/access', 'operator', batch);
      assert.equal(retried.data.items.filter((item: {outcome: string}) => item.outcome === 'unchanged').length, 4);
      const { config } = await import('../config');
      const { saveNoteDiscoveryBilling, setNoteDiscoveryEnvironment } = await import('../services/noteDiscoveryEnvironment');
      await setNoteDiscoveryEnvironment(false);
      await saveNoteDiscoveryBilling({
        model: config.NOTE_DISCOVERY_MODEL, embeddingProvider: config.EMBEDDING_PROVIDER, embeddingModel: config.EMBEDDING_MODEL,
        inputPrice: '2', outputPrice: '8', embeddingPrice: '0', userDaily: '1', globalDaily: '5', reservation: '0.1',
      });
      const switches = await request('/access', 'owner', { ...batch, enable: true });
      assert.deepEqual(switches.data.switches.map(({ agent, enabled }: { agent: string; enabled: boolean }) => [agent, enabled]),
        [['note_discovery', true], ['proactive_question', true]]);
      const authorized = await request('/accounts?granted=proactive_question&q=tester', 'operator');
      assert.equal(authorized.data.items.length, 2);
      assert(!JSON.stringify(authorized.data).includes('private0@'));
      assert.equal((await request('/accounts?q=%5B', 'operator')).status, 200);
      await recordProactiveQuestionWorkerHeartbeat();
      await recordAgentLoopProgress('noteDiscoveryLoop', 'failedAt');
      await recordAgentLoopProgress('proactiveQuestionLoop', 'completedAt');
      const status = (await request('/status', 'operator')).data;
      assert.equal(status.worker.online, true);
      assert(status.note_discovery.loop.failedAt && status.proactive_question.loop.completedAt);

      const { default: ProductEvent } = await import('../models/ProductEvent');
      await ProactiveQuestionRun.create({ userId: uid, idempotencyKey: 'legacy-no-result',
        watermark: { changedAt: new Date() }, status: 'completed' });
      await ProductEvent.create({ userId: uid, name: 'proactive_question_prepared', dayKey: '2026-11-30',
        source: 'server', properties: { outcome: 'no_result', queueMs: 0 } });
      assert.equal((await request('/diagnostics?agent=proactive_question&owner=' + uid, 'operator')).data.lastOutcome, 'no_result');
      const failedRun = await ProactiveQuestionRun.create({ userId: uid, idempotencyKey: 'technical-rejection',
        watermark: { changedAt: new Date() }, status: 'failed', outcomeReason: 'unchecked_search' });
      const failures = await request('/runs?agent=proactive_question&owner=' + uid + '&status=failed', 'operator');
      assert.deepEqual(failures.data.items.map(({ failure }: { failure: string }) => failure), ['unchecked_search']);
      const byId = await request('/runs?agent=proactive_question&id=' + failedRun.id.toUpperCase(), 'operator');
      assert.deepEqual(byId.data.items.map(({ id }: { id: string }) => id), [failedRun.id]);
      assert.deepEqual((await request('/runs?agent=proactive_question&id=' + failedRun.id + '&owner=' + second, 'operator')).data.items, []);
      assert.equal((await request('/runs?agent=proactive_question&id=invalid', 'operator')).status, 400);

      const { default: NoteDiscoveryPreference } = await import('../models/NoteDiscoveryPreference');
      const { default: InspirationRun } = await import('../models/InspirationRun');
      const future = new Date(Date.now() + 120_000);
      await NoteDiscoveryPreference.create({ userId: uid, automaticEnabled: true,
        schedule: { changedWatermark: { changedAt: new Date() }, dueAt: future } });
      const scheduled = await request('/queue?agent=note_discovery&owner=' + uid, 'operator');
      assert.equal(scheduled.data.counts.scheduled, 1);
      assert.equal(scheduled.data.items[0].phase, 'scan');
      const queuedRun = await NoteDiscoveryRun.create({ userId: uid, idempotencyKey: 'queued-fixture', availableAt: new Date(),
        watermark: { changedAt: new Date() }, status: 'queued' });
      const queued = await request('/queue?agent=note_discovery&owner=' + uid, 'operator');
      assert.deepEqual(queued.data.counts, { waiting: 1 });
      assert.equal(queued.data.items[0].phase, 'run');
      assert.equal((await request('/queue?agent=note_discovery&id=' + queuedRun.id, 'operator')).data.items[0].id, queuedRun.id);
      assert.deepEqual((await request('/queue?agent=note_discovery&owner=' + second, 'operator')).data.counts, {});
      const deferredScan = await ProactiveQuestionState.create({ owner: second, automaticEnabled: true, changedVersion: 1, scannedVersion: 0,
        dueAt: future, deferredReason: 'daily_limit' });
      const delayed = await request('/queue?agent=proactive_question&state=deferred', 'operator');
      assert.equal(delayed.data.counts.deferred, 1);
      assert.equal(delayed.data.items[0].reason, 'daily_limit');
      assert.equal((await request('/queue?agent=proactive_question&id=' + deferredScan.id, 'operator')).data.items[0].id, deferredScan.id);
      assert.deepEqual((await request('/queue?agent=proactive_question&id=' + queuedRun.id, 'operator')).data.items, []);
      await InspirationRun.create({ userId: uid, cycleAt: new Date(), attemptAt: new Date(), state: 'claimed',
        leaseUntil: new Date(Date.now() - 3000), budgetDay: '2026-12-01', token: 'must-not-project' });
      const inspiration = await request('/queue?agent=inspiration', 'operator');
      assert.equal(inspiration.data.counts.expired, 1);
      assert(!JSON.stringify(inspiration).includes('must-not-project'));

      const note = await Note.create({ userId: uid, content: '用户笔记原文不可投影', contentText: '用户笔记原文不可投影' });
      const questionId = String(new Types.ObjectId());
      const evidence = [{ noteId: note.id, revision: 1, excerpt: '用户笔记原文不可投影' }];
      await ProactiveQuestionState.create({ owner: uid, question: { id: questionId, text: '生成的问题是什么？', whyNow: '原因',
        topicKey: '主题', angle: '角度', evidence, checkedNoteVersions: [note.id + ':1'], expiresAt: new Date(Date.now() + 60_000) } });
      const projection = (await request('/results?kind=current', 'operator')).data;
      assert.equal(projection.items[0].id, questionId);
      assert(!JSON.stringify(projection).includes('生成的问题'));
      const review = { kind: 'current', owner: uid, id: questionId, reason };
      assert.equal((await request('/review', 'operator', review)).status, 403);
      assert.equal((await request('/review', 'owner', { ...review, owner: second })).status, 404);
      const checked = await request('/review', 'owner', review);
      assert.equal(checked.status, 200);
      assert.equal(checked.data.title, '生成的问题是什么？');
      assert.equal(checked.data.checkedSourceCount, 1);
      assert(!JSON.stringify(checked.data).includes(note.id));
      assert(!JSON.stringify(checked.data).includes('用户笔记原文不可投影'));

      const run = await NoteDiscoveryRun.create({ userId: uid, idempotencyKey: 'fixture', watermark: { changedAt: new Date() },
        generation: 1, status: 'completed' });
      const discoveryId = new Types.ObjectId();
      await NoteDiscovery.collection.insertOne({ _id: discoveryId, userId: uid, runId: run._id, generation: 1,
        status: 'ready', title: '生成的笔记发现', observation: '生成观察', evidence, createdAt: new Date(), exposedAt: new Date() });
      assert.equal((await request('/runs?agent=note_discovery&status=completed', 'operator')).data.items.length, 1);
      const items = (await request('/results?kind=discovery', 'operator')).data.items;
      assert.equal(items.length, 1);
      assert(!JSON.stringify(items).includes('生成的笔记发现'));
      assert.equal((await request('/review', 'owner', { kind: 'discovery', id: discoveryId, owner: uid, reason })).data.title, '生成的笔记发现');
      assert.equal((await request('/metrics?agent=note_discovery', 'operator')).data.displayed, 1);

      const chat = await Chat.create({ userId: uid, sourceMode: 'proactive_question', questionId: 'answered-fixture', title: 'fixture',
        messages: [{ role: 'assistant', content: '生成的历史开场' }, { role: 'user', content: '隐私用户答案' }] });
      const answered = (await request('/review', 'owner', { kind: 'answered', id: chat.id, owner: uid, reason })).data;
      assert.deepEqual(answered.paragraphs, ['生成的历史开场']);
      await Note.updateOne({ _id: note._id }, { $inc: { revision: 1 } });
      assert.equal((await request('/review', 'owner', review)).status, 404);
      const audits = await AdminAuditLog.find({ action: 'ai.agent_content_reviewed', status: 'succeeded' }).lean();
      assert.equal(audits.length, 3);
      assert(!JSON.stringify(audits).includes('生成的问题'));

      const { runProactiveQuestionForAccount } = await import('../services/proactiveQuestionRuntime');
      const { createDiscoveryProvider } = await import('../services/noteDiscoveryProvider');
      const { fixturePrice } = await import('./noteDiscoveryRunnerFixture');
      const { default: AiUsageEvent } = await import('../models/AiUsageEvent');
      const { setTimeout: delay } = await import('node:timers/promises');
      await Note.create({ userId: second, title: '来自用户的非诊断标题', content: '这是用于测试主动提问的有效笔记内容。' });
      let persistedBeforeDispatch = false;
      const provider = createDiscoveryProvider(fixturePrice, async () => {
        const active = await ProactiveQuestionRun.findOne({ userId: second, status: 'running' }).lean();
        persistedBeforeDispatch = Boolean(active?.providerCalls?.[0]?.requestId && !active.providerCalls[0].finishedAt);
        throw Object.assign(new Error('private transport body'), { code: 'ENOTFOUND',
          config: { headers: { Authorization: 'private request credentials' } } });
      })!;
      const options = { getProvider: async () => provider };
      await runProactiveQuestionForAccount(String(second), AbortSignal.timeout(10000), options);
      await ProactiveQuestionState.updateOne({ owner: second }, { $set: { dueAt: new Date(0) } });
      await runProactiveQuestionForAccount(String(second), AbortSignal.timeout(10000), options);
      const traced = await ProactiveQuestionRun.findOne({ userId: second }).lean();
      assert(persistedBeforeDispatch && traced);
      const lookup = await request('/runs?agent=proactive_question&id=' + traced._id, 'operator');
      const trace = lookup.data.items[0].providerCalls[0];
      assert.equal(lookup.data.items[0].failure, 'usage_unknown');
      assert.equal(trace.attempt, 1);
      assert.equal(trace.delivery, 'delivery_unknown');
      assert.equal(trace.phase, 'dns');
      assert.equal(trace.code, 'ENOTFOUND');
      assert(trace.startedAt && trace.finishedAt && trace.durationMs >= 0);
      assert(!JSON.stringify(lookup).match(/private transport body|private request credentials|非诊断标题/));
      let usage: { errorCode?: string } | null = null;
      for (let i = 0; i < 20 && !usage; i++) {
        usage = await AiUsageEvent.findOne({ requestId: trace.requestId }).select('errorCode').lean<{ errorCode?: string }>();
        if (!usage) await delay(25);
      }
      assert.equal(usage?.errorCode, 'ENOTFOUND');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  } finally { await cleanup(); }
});
