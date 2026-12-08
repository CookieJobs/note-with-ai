import test from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { claimProactiveQuestion, completeProactiveQuestion, readPreparedQuestion } from '../services/proactiveQuestionStore';

test('local experiments claim a quota-deferred question without skipping other delays', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const previous = config.AGENT_USAGE_LIMITS_DISABLED;
  try {
    const now = new Date('2026-11-28T01:00:00Z');
    const [quota, unavailable] = await ProactiveQuestionState.create(['daily_limit', 'provider_unavailable'].map(deferredReason => ({
      owner: new Types.ObjectId(), changedVersion: 1, dueAt: new Date(now.getTime() + 60_000), deferredReason,
    })));
    assert.equal(await claimProactiveQuestion(String(quota.owner), now), null);
    config.AGENT_USAGE_LIMITS_DISABLED = true;
    assert.ok(await claimProactiveQuestion(String(quota.owner), now));
    assert.equal(await claimProactiveQuestion(String(quota.owner), now), null);
    assert.equal(await claimProactiveQuestion(String(unavailable.owner), now), null);
  } finally {
    config.AGENT_USAGE_LIMITS_DISABLED = previous;
    await cleanup();
  }
});

test('offline preparation elects one worker and exposes the saved question only to its owner', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    await ProactiveQuestionState.init();
    const owner = new Types.ObjectId().toHexString();
    const now = new Date('2026-11-28T01:00:00Z');
    await ProactiveQuestionState.create({ owner, changedVersion: 1, dueAt: now });
    const claims = await Promise.all([claimProactiveQuestion(owner, now), claimProactiveQuestion(owner, now)]);
    const claim = claims.find(value => value !== null)!;
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await readPreparedQuestion(owner, now), null);
    const question = { id: new Types.ObjectId().toHexString(), text: '你现在还想做管理吗？', whyNow: '近期体验改变了选择条件', topicKey: 'career-management', angle: 'mentoring', evidence: [], expiresAt: new Date('2026-12-05T01:00:00Z') };
    assert.equal(await completeProactiveQuestion(claim, question, now), true);
    assert.equal((await readPreparedQuestion(owner, now))?.id, question.id);
    assert.equal(await readPreparedQuestion(new Types.ObjectId().toHexString(), now), null);
    assert.equal(await claimProactiveQuestion(owner, now), null);
    assert.equal(await completeProactiveQuestion(claim, question, now), false);
    const later = new Date('2026-12-06T01:00:00Z');
    await ProactiveQuestionState.updateOne({ owner }, { $inc: { changedVersion: 1 }, $set: { dueAt: later } });
    const stale = await claimProactiveQuestion(owner, later);
    assert(stale);
    await ProactiveQuestionState.updateOne({ owner }, { $inc: { changedVersion: 1 } });
    assert.equal(await completeProactiveQuestion(stale, null, later), false);
    const afterLease = new Date(later.getTime() + 120_000);
    const replacement = await claimProactiveQuestion(owner, afterLease);
    assert(replacement);
    assert.notEqual(replacement.token, stale.token);
    assert.equal(await completeProactiveQuestion(stale, null, afterLease), false);
    assert.equal(await completeProactiveQuestion(replacement, null, afterLease), true);
    assert.equal(await claimProactiveQuestion(owner, afterLease), null);
  } finally {
    await cleanup();
  }
});

test('background reconciliation prepares from saved notes without a page visit', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const { Note } = await import('../models/Note');
    const { prepareForAccount } = await import('../services/proactiveQuestionWorker');
    const { prepareProactiveQuestion } = await import('../services/proactiveQuestionAgent');
    const { createDiscoveryProvider } = await import('../services/noteDiscoveryProvider');
    const { fixturePrice } = await import('./noteDiscoveryRunnerFixture');
    const provider = createDiscoveryProvider(fixturePrice)!;
    const owner = new Types.ObjectId().toHexString();
    const older = '我想做管理，因为我喜欢帮人成长。';
    const newer = '带新人改方案是这周最有成就感的事。';
    const recentText = newer + '这是同一篇笔记的其他内容。'.repeat(154);
    const longText = '一篇与选题无关的长记录。'.repeat(900);
    const [first, second, long] = await Note.create([
      { userId: owner, title: '之前的职业选择', content: older, contentText: older },
      { userId: owner, title: '这周带新人', content: recentText, contentText: recentText },
      { userId: owner, title: '长记录', content: longText, contentText: longText },
      { userId: owner, title: '另一条管理记录', content: '管理也可以从一次协作开始。', contentText: '管理也可以从一次协作开始。' },
      ...Array.from({ length: 4 }, (_, i) => ({
        userId: owner, title: '其他已保存笔记' + i, content: '另一段当天的记录。',
      })),
    ]);
    const evidence = [
      { noteId: first.id, revision: 1, excerpt: older },
      { noteId: second.id, revision: 1, excerpt: newer },
    ];
    let calls = 0;
    let readRecentBeforeLastToolTurn = false;
    let omittedLongNote = false;
    let checkedRelated = false;
    let now = new Date('2026-11-28T01:00:00Z');
    const options = {
      now: () => now,
      eligible: async () => true,
      prepare: () => prepareProactiveQuestion(owner, (...args) => ({
        ...provider.prepare(...args),
        async send() {
          const [messages, , toolOptions] = args;
          calls++;
          const hasRecentNotes = messages.some(message => message.role === 'user' && message.content.includes(second.id));
          if (calls === 2) {
            readRecentBeforeLastToolTurn = messages.some(message => message.role === 'tool' && message.content.includes(newer));
          }
          const tools = calls === 1
            ? hasRecentNotes
              ? [['readOwnNote', { noteId: second.id }]] as const
              : [['listRecentNotes', { limit: 5 }]] as const
            : hasRecentNotes
              ? [...[long.id, first.id].map(noteId => ['readOwnNote', { noteId }] as const), ['searchOwnNotes', { query: '管理' }] as const]
              : [['searchOwnNotes', { query: '管理' }]] as const;
          if (toolOptions?.toolChoice === 'auto') return {
            delivery: 'response_received', usage: null, response: 'tools',
            arguments: tools.map(([, args]) => args),
            message: {
              role: 'assistant', content: null,
              tool_calls: tools.map(([name, args], i) => ({
                type: 'function', id: `call-${calls}-${i}`, function: { name, arguments: JSON.stringify(args) },
              })),
            },
          };
          const finalContext = messages.find(message => message.role === 'user')?.content ?? '';
          omittedLongNote = !finalContext.includes(long.id) && !finalContext.includes(longText);
          checkedRelated = finalContext.includes('管理也可以从一次协作开始。');
          return {
            delivery: 'response_received', usage: null, response: 'ok',
            content: JSON.stringify(hasRecentNotes ? {
              type: 'ready', text: '如果继续做专业工作也能经常带新人，你还想做管理吗？',
              whyNow: newer, topicKey: 'career-management', angle: 'mentoring', evidence,
            } : { type: 'no_result', reason: 'thin_evidence' }),
          };
        },
      }), now),
    };
    assert.equal(await prepareForAccount(owner, options), false);
    assert.equal(calls, 0);
    now = new Date(now.getTime() + 120_000);
    const committed = await prepareForAccount(owner, options);
    assert(checkedRelated, 'the server supplies unread search matches to the final model call');
    assert(readRecentBeforeLastToolTurn, 'the full recent note fits before the last tool turn');
    assert(omittedLongNote, 'the unrelated long note is omitted without losing the final turn');
    assert.equal(committed, true);
    assert.equal((await readPreparedQuestion(owner, now))?.evidence.length, 2);
    assert.equal(await prepareForAccount(owner, options), false);
    assert.equal(calls, 3);
    const { config } = await import('../config');
    const { default: express } = await import('express');
    const { default: router } = await import('../routes/chat');
    const { generateToken } = await import('../utils/jwt');
    const { grantDiscoveryTestUser } = await import('./noteDiscoveryTestMongo');
    await grantDiscoveryTestUser(owner);
    const token = generateToken({ userId: owner, username: 'fixture', email: owner + '@discovery-fixture.invalid' });
    config.PROACTIVE_QUESTION_ACCOUNT_IDS.push(owner);
    const app = express();
    app.use(express.json());
    app.use('/api/chat', router);
    const { globalErrorHandler } = await import('../utils/errorHandler');
    app.use(globalErrorHandler);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const address = server.address();
      assert(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/api/chat/proactive-question/current`;
      const headers = { Authorization: 'Bearer ' + token };
      await ProactiveQuestionState.updateOne({ owner }, { $set: { 'question.expiresAt': new Date(Date.now() + 60_000) } });
      const before = await ProactiveQuestionState.findOne({ owner }).lean();
      for (let read = 0; read < 2; read++) {
        const response = await fetch(url, { headers });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const body = await response.json() as { data: { experience: string; question: { id: string; evidence?: unknown; sourceNotes: unknown[] } } };
        assert.equal(body.data.experience, 'proactive');
        assert.equal(body.data.question.id, before?.question?.id);
        assert.equal(body.data.question.evidence, undefined);
        assert.deepEqual(body.data.question.sourceNotes, [
          { noteId: first.id, title: '之前的职业选择', noteDate: first.updatedAt.toISOString() },
          { noteId: second.id, title: '这周带新人', noteDate: second.updatedAt.toISOString() },
        ]);
      }
      const evidenceUrl = url.replace(/current$/, before?.question?.id + '/evidence');
      const evidenceResponse = await fetch(evidenceUrl, { headers });
      assert.equal(evidenceResponse.status, 200);
      const body = await evidenceResponse.json() as { data: { sources: { excerpt: string }[] } };
      assert.deepEqual(body.data.sources.map(source => source.excerpt), [older, newer]);
      const unknownId = new Types.ObjectId().toHexString();
      const missingEvidence = await fetch(url.replace(/current$/, unknownId + '/evidence'), { headers });
      assert.equal(missingEvidence.status, 404);
      assert.deepEqual(await ProactiveQuestionState.findOne({ owner }).lean(), before);
      const preparedQuestion = before?.question;
      assert(preparedQuestion);
      const answerRequestId = randomUUID();
      const answerStatusUrl = url.replace(/current$/, preparedQuestion.id + '/answer-status');
      const checkStatus = async (requestId: string, authorization = headers) => {
        const response = await fetch(`${answerStatusUrl}?requestId=${requestId}`, { headers: authorization });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        return (await response.json() as { data: { status: string; sessionId?: string; session?: Record<string, unknown> } }).data;
      };
      assert.deepEqual(await checkStatus(answerRequestId), { status: 'uncommitted' });
      await ProactiveQuestionState.updateOne({ owner }, { $set: { answerLease: {
        token: 'fixture', questionId: preparedQuestion.id, expiresAt: new Date(Date.now() + 60_000),
      } } });
      assert.deepEqual(await checkStatus(answerRequestId), { status: 'pending' });
      await ProactiveQuestionState.updateOne({ owner }, { $unset: { answerLease: 1 } });
      const { default: Chat } = await import('../models/Chat');
      const { ProductEventService } = await import('../services/productEventService');
      const visitId = randomUUID();
      const visitEvent = { userId: owner, name: 'proactive_question_visit' as const, source: 'web' as const,
        properties: { visitId, displayed: true, ready: true, questionId: preparedQuestion.id, hasMaterial: true, readMs: 10 },
        occurredAt: new Date(Date.now() - 1000) };
      await ProductEventService.trackProductEvent(visitEvent);
      await ProductEventService.trackProductEvent(visitEvent);
      await ProductEventService.trackProductEvent({ ...visitEvent, properties: { visitId: randomUUID(),
        displayed: false, ready: false, hasMaterial: false, readMs: 30 } });
      const saved = await Chat.create({ userId: owner, questionId: preparedQuestion.id,
        questionRequestId: answerRequestId, questionAnswerHash: 'private-hash', sourceMode: 'proactive_question', title: '已保存的首答',
        messages: [{ role: 'assistant', content: preparedQuestion.text }, { role: 'user', content: '我想先做专业岗。' }, { role: 'assistant', content: '可以继续聊。' }],
      });
      const recovered = await checkStatus(answerRequestId);
      assert.equal(recovered.status, 'committed');
      assert.equal(recovered.session?.id, saved.id);
      assert.equal(recovered.session?.questionRequestId, undefined);
      assert.equal(recovered.session?.questionAnswerHash, undefined);
      assert.deepEqual(await checkStatus(randomUUID()), { status: 'conflict', sessionId: saved.id });
      const other = new Types.ObjectId().toHexString();
      await grantDiscoveryTestUser(other);
      const otherToken = generateToken({ userId: other, username: 'other', email: other + '@discovery-fixture.invalid' });
      assert.deepEqual(await checkStatus(answerRequestId, { Authorization: 'Bearer ' + otherToken }), { status: 'uncommitted' });
      const { getAgentAccountDiagnostics, getAgentResultMetrics, listAgentResults } = await import('../services/admin/adminAgentManagement');
      const metrics = await getAgentResultMetrics('proactive_question');
      assert.equal('visits' in metrics && metrics.visits, 2);
      assert.equal('readyVisits' in metrics && metrics.readyVisits, 1);
      assert.equal('exposedQuestions' in metrics && metrics.exposedQuestions, 1);
      assert.equal('answeredExposedQuestions' in metrics && metrics.answeredExposedQuestions, 1);
      assert.equal((await getAgentAccountDiagnostics('proactive_question', owner)).hasCandidate, false);
      assert.deepEqual(await listAgentResults('current', 1, owner), { items: [], hasNext: false });
      await Chat.deleteOne({ _id: saved._id });

      const feedbackUrl = url.replace(/current$/, preparedQuestion.id + '/feedback');
      const feedbackRequest = randomUUID();
      const submit = () => fetch(feedbackUrl, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'incorrect', requestId: feedbackRequest }) });
      assert.equal((await submit()).status, 200);
      assert.equal((await submit()).status, 200);
      const preferences = await fetch(url.replace(/current$/, 'preferences'), { headers });
      const { data: { feedback } } = await preferences.json() as { data: { feedback: Record<string, string>[] } };
      assert.equal(feedback.length, 1);
      assert.equal(feedback[0].questionText, preparedQuestion.text);
      assert.equal(feedback[0].topicKey, undefined);
      const deleteFeedback = (id: string) => fetch(url.replace(/current$/, 'feedback/' + id), { method: 'DELETE', headers });
      assert.equal((await deleteFeedback(feedback[0].id)).status, 200);
      assert.equal((await deleteFeedback(feedback[0].id)).status, 200);
      assert.equal((await deleteFeedback(new Types.ObjectId().toHexString())).status, 404);
      // Restore the prepared fixture independently to exercise note-version invalidation.
      await ProactiveQuestionState.updateOne({ owner }, { $set: { question: preparedQuestion, changedVersion: before.changedVersion } });
      const { withdrawQuestionWithStaleNote } = await import('../services/proactiveQuestionStore');
      assert.equal((await withdrawQuestionWithStaleNote(owner, first.id, 1)).modifiedCount, 0);
      assert.equal((await withdrawQuestionWithStaleNote(new Types.ObjectId().toHexString(), first.id, 2)).modifiedCount, 0);
      await Note.updateOne({ _id: first._id }, { $inc: { revision: 1 } });
      const stale = await fetch(url, { headers });
      assert.equal((await stale.json() as { data: { question: unknown } }).data.question, null);
      assert.equal((await withdrawQuestionWithStaleNote(owner, first.id, 2)).modifiedCount, 1);
      const withdrawn = await ProactiveQuestionState.findOne({ owner }).lean();
      assert.equal(withdrawn?.question, undefined);
      assert.equal(withdrawn?.changedVersion, before?.changedVersion);
      assert.equal(calls, 3);
      const preference = url.replace(/current$/, 'preferences');
      const toggle = (automaticEnabled: boolean) => fetch(preference, {
        method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ automaticEnabled }),
      });
      const disabled = await toggle(false);
      assert.equal(disabled.status, 200);
      const hidden = await fetch(url, { headers });
      assert.deepEqual((await hidden.json() as { data: unknown }).data, { experience: 'proactive', question: null, questions: [] });
      assert.equal(await claimProactiveQuestion(owner, new Date()), null);
      assert.equal((await toggle(true)).status, 200);
      assert.equal(calls, 3);
    } finally {
      config.PROACTIVE_QUESTION_ACCOUNT_IDS.splice(config.PROACTIVE_QUESTION_ACCOUNT_IDS.indexOf(owner), 1);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }

  } finally {
    await cleanup();
  }
});

test('first answer commits exactly one session and replays without its session ID', noteDiscoveryMongoTestOptions, async context => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const { config } = await import('../config');
  const owner = new Types.ObjectId().toHexString();
  config.PROACTIVE_QUESTION_ACCOUNT_IDS.push(owner);
  try {
    const { Note } = await import('../models/Note');
    const { default: Chat } = await import('../models/Chat');
    const { chatService } = await import('../services/chatService');
    const { answerProactiveQuestion } = await import('../services/proactiveQuestionAnswer');
    const { grantDiscoveryTestUser } = await import('./noteDiscoveryTestMongo');
    await grantDiscoveryTestUser(owner);
    await Chat.init();
    const body = '我想做管理，因为我喜欢帮人成长。';
    const note = await Note.create({ userId: owner, content: body, contentText: body });
    const questionId = new Types.ObjectId().toHexString();
    await ProactiveQuestionState.create({ owner, question: {
      id: questionId, text: '你还想做管理吗？', whyNow: '做管理的理由', topicKey: 'management', angle: 'reason',
      expiresAt: new Date(Date.now() + 60_000), evidence: [{ noteId: note.id, revision: 1, excerpt: body }],
    } });
    let modelCalls = 0;
    let started!: () => void;
    let resume!: () => void;
    const modelStarted = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const stream = context.mock.method(chatService, 'streamChat', async function* () {
      modelCalls++;
      started();
      await release;
      yield '这个区别值得继续聊。';
    });
    const request = { userId: owner, questionId, requestId: 'first-answer',
      messages: [{ role: 'user' as const, content: '我还想参与决定方向。' }], onChunk: () => false };
    const pending = answerProactiveQuestion(request);
    await modelStarted;
    try {
      await assert.rejects(answerProactiveQuestion({ ...request, requestId: 'other-device' }), {
        details: { code: 'QUESTION_ANSWER_IN_PROGRESS' },
      });
      assert.equal(await Chat.countDocuments({ userId: owner }), 0);
    } finally { resume(); }
    const result = await pending;
    const saved = await Chat.findById(result.session._id);
    assert.deepEqual(saved?.messages.map(message => message.role), ['assistant', 'user', 'assistant']);
    assert.equal(saved?.messages[2].sourceSnapshots?.[0]?.contentText, body);
    const originalMessageId = String(saved?.messages[1]._id);
    const { chatTurnCommitService } = await import('../services/chatTurnCommitService');
    await chatTurnCommitService.streamAndCommit({
      userId: owner, sessionId: String(result.session._id),
      messages: [{ role: 'user', content: '可以接着聊吗？' }], onChunk: () => true,
    });
    const continued = await Chat.findById(result.session._id);
    assert.equal(continued?.messages.length, 5);
    assert.equal(String(continued?.messages[1]._id), originalMessageId);

    const replay = await answerProactiveQuestion(request);
    await assert.rejects(answerProactiveQuestion({ ...request, messages: [{ role: 'user', content: '不同内容' }] }), {
      details: { code: 'QUESTION_ALREADY_ANSWERED', sessionId: String(result.session._id) },
    });
    assert.equal(String(replay.session._id), String(result.session._id));
    assert.equal(await Chat.countDocuments({ userId: owner }), 1);
    assert.equal(modelCalls, 2);
    assert.equal(stream.mock.callCount(), 2);
    assert.equal(await readPreparedQuestion(owner, new Date()), null);
    await assert.rejects(answerProactiveQuestion({ ...request, requestId: 'other-device' }), {
      details: { code: 'QUESTION_ALREADY_ANSWERED', sessionId: String(result.session._id) },
    });
  } finally {
    config.PROACTIVE_QUESTION_ACCOUNT_IDS.splice(config.PROACTIVE_QUESTION_ACCOUNT_IDS.indexOf(owner), 1);
    await cleanup();
  }
});
