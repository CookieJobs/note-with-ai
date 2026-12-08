import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import { Types } from 'mongoose';
import { config } from '../config';
import Chat from '../models/Chat';
import { Note } from '../models/Note';
import ProductEvent from '../models/ProductEvent';
import { ProactiveQuestionRun } from '../models/NoteDiscoveryRun';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import User from '../models/User';
import router from '../routes/chat';
import { chatService } from '../services/chatService';
import { answerProactiveQuestion } from '../services/proactiveQuestionAnswer';
import { hasProactiveQuestionAccess, setAdminProactiveQuestionAccess } from '../services/proactiveQuestionRollout';
import { reconcileProactiveQuestionInput } from '../services/proactiveQuestionScheduling';
import { readPreparedQuestion, type PreparedQuestion } from '../services/proactiveQuestionStore';
import { prepareForAccount, type ProactiveQuestionPublication } from '../services/proactiveQuestionWorker';
import { globalErrorHandler } from '../utils/errorHandler';
import { generateToken } from '../utils/jwt';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

const newId = () => new Types.ObjectId().toHexString();

async function account(proactiveQuestionAccess = true) {
  const id = newId();
  const email = id + '@proactive-test.invalid';
  await User.collection.insertOne({ _id: new Types.ObjectId(id), email, isActive: true, proactiveQuestionAccess });
  return { id, token: generateToken({ userId: id, username: 'fixture', email }) };
}

async function serveChat() {
  const app = express();
  app.use(express.json());
  app.use('/api/chat', router);
  app.use(globalErrorHandler);
  const listening = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { listening.once('listening', resolve); listening.once('error', reject); });
  const address = listening.address();
  assert(address && typeof address !== 'string');
  return {
    request: (token: string, path: string, method = 'GET', body?: object) => fetch(`http://127.0.0.1:${address.port}/api/chat/proactive-question${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body && { body: JSON.stringify(body) }),
    }),
    close: () => new Promise<void>((resolve, reject) => listening.close(error => error ? reject(error) : resolve())),
  };
}

async function readQuestions(server: Awaited<ReturnType<typeof serveChat>>, token: string) {
  const response = await server.request(token, '/current');
  assert.equal(response.status, 200);
  return (await response.json() as {
    data: {
      question: { id: string; text: string; savedTextOnly?: boolean; sourceNotes?: { noteId: string }[] } | null;
      questions: { id: string; text: string; savedTextOnly?: boolean; sourceNotes?: { noteId: string }[] }[];
      replacement?: { requestId: string; action: string };
    };
  }).data;
}

test('Q3 feedback suppresses the affected angle or topic until revoked without synchronous generation', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    for (const action of ['incorrect', 'resolved', 'replace'] as const) {
      const owner = await account();
      const text = '每次带新人都让我更清楚自己喜欢参与什么。';
      const note = await Note.create({ userId: owner.id, title: '岗位考虑', content: text, contentText: text });
      let now = new Date();
      let calls = 0;
      let publication: ProactiveQuestionPublication | undefined;
      const first: PreparedQuestion = {
        id: newId(), text: '你希望用怎样的方式支持新人？', whyNow: '岗位选择出现了新的机会。',
        topicKey: 'career', angle: 'mentoring', evidence: [{ noteId: note.id, revision: 1, excerpt: text }],
        expiresAt: new Date(now.getTime() + 7 * 86_400_000),
      };
      let candidate = { ...first, id: newId(), text: '在新岗位上，你还想怎样帮新人？' };
      const probe = () => prepareForAccount(owner.id, {
        now: () => now, eligible: async () => true,
        prepare: async () => { calls++; return { question: candidate }; },
        onPublication: value => { publication = value; },
      });
      assert.equal(await probe(), false);
      await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { question: first } });
      const response = await server.request(owner.token, `/${first.id}/feedback`, 'POST', { action, requestId: randomUUID() });
      assert.equal(response.status, 200);
      const reply = await server.request(owner.token, '/preferences');
      const { data } = await reply.json() as { data: { feedback: { id: string; action: string; questionText: string }[] } };
      assert.equal(data.feedback.length, 1);
      assert.equal(data.feedback[0].questionText, first.text);
      assert.equal(data.feedback[0].action, action);
      const feedbackId = data.feedback[0].id;
      assert.equal(await readPreparedQuestion(owner.id, now), null);
      assert.equal(calls, 0);
      now = new Date(Date.now() + 180_000);
      assert.equal(await probe(), true);
      assert.deepEqual(publication, { outcome: 'suppressed', reason: 'prior_feedback' });
      assert.equal(await readPreparedQuestion(owner.id, now), null);
      const sameAngleCandidate = candidate;
      candidate = { ...candidate, id: newId(), angle: 'decision-responsibility', text: '你想承担哪种决策责任？' };
      await ProactiveQuestionState.updateOne({ owner: owner.id }, { $inc: { changedVersion: 1 }, $set: { dueAt: now } });
      assert.equal(await probe(), true);
      assert.deepEqual(publication, action === 'incorrect' ? { outcome: 'ready', reason: undefined } : { outcome: 'suppressed', reason: 'prior_feedback' });
      await ProactiveQuestionState.updateOne({ owner: owner.id }, { $unset: { question: 1 } });
      if (action === 'replace') {
        candidate = { ...candidate, id: newId(), topicKey: 'team-communication' };
        await ProactiveQuestionState.updateOne({ owner: owner.id }, { $inc: { changedVersion: 1 }, $set: { dueAt: now } });
        assert.equal(await probe(), true);
        assert.equal((await readPreparedQuestion(owner.id, now))?.topicKey, 'team-communication');
        await ProactiveQuestionState.updateOne({ owner: owner.id }, { $unset: { question: 1 } });
      }
      candidate = sameAngleCandidate;
      assert.equal((await server.request(owner.token, `/feedback/${feedbackId}`, 'DELETE')).status, 200);
      assert.equal((await server.request(owner.token, `/feedback/${feedbackId}`, 'DELETE')).status, 200);
      assert.equal(calls, action === 'replace' ? 3 : 2);
      assert.equal(await readPreparedQuestion(owner.id, now), null);
      now = new Date(Date.now() + 181_000);
      assert.equal(await probe(), true);
      assert.deepEqual(publication, { outcome: 'ready', reason: undefined });
      assert.equal((await readPreparedQuestion(owner.id, now))?.text, sameAngleCandidate.text);
    }
  } finally { await server.close(); await cleanup(); }
});

test('Q3 concurrent retries sharing one feedback request both succeed and record one action', noteDiscoveryMongoTestOptions, async context => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const note = await Note.create({ userId: owner.id, content: '我倾向把新人指导安排在固定的周三。' });
    const questionId = newId();
    await ProactiveQuestionState.create({ owner: owner.id, question: {
      id: questionId, text: '你现在想把新人指导安排在哪一天？', whyNow: '安排有了变化。', topicKey: 'career', angle: 'time',
      evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 60_000),
    } });
    const requestId = randomUUID();
    const path = `/${questionId}/feedback`;
    const original = ProactiveQuestionState.findOne;
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    // Hold the first two dedup lookups until they have both observed no prior action.
    const mock = context.mock.method(ProactiveQuestionState, 'findOne', function (this: typeof ProactiveQuestionState, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args);
      const filter = args[0] as { feedback?: { $elemMatch?: { requestId?: string } } };
      if (filter.feedback?.$elemMatch?.requestId !== requestId || arrived >= 2) return result;
      return { lean: async () => {
        const value = await result.lean();
        if (++arrived === 2) release();
        await bothRead;
        return value;
      } };
    } as typeof ProactiveQuestionState.findOne);
    try {
      const requests = await Promise.all(Array.from({ length: 2 }, () => server.request(owner.token, path, 'POST', { action: 'incorrect', requestId })));
      assert.deepEqual(requests.map(request => request.status), [200, 200]);
    } finally { mock.mock.restore(); }
    const state = await ProactiveQuestionState.findOne({ owner: owner.id }).lean();
    assert.equal(state?.feedback.length, 1);
    assert.equal(state?.changedVersion, 1);
    assert.equal((await server.request(owner.token, path, 'POST', { action: 'resolved', requestId })).status, 400);
    assert.equal((await server.request(owner.token, path, 'POST', { action: 'skip', requestId: randomUUID() })).status, 400);
  } finally { await server.close(); await cleanup(); }
});

test('B3 B5 C3 blank visits do not schedule, revoked access is isolated and expired sources cannot start answers', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    await ProductEvent.createIndexes();
    const owner = await account();
    const legacy = await account(false);
    const other = await account();
    const visitId = randomUUID();
    const visit = { visitId, displayed: false, ready: false, readMs: 20 };
    const current = async (token: string) => {
      const response = await server.request(token, '/current');
      assert.equal(response.status, 200);
      return (await response.json() as { data: { experience: string; question: { id: string } | null } }).data;
    };
    assert.deepEqual(await current(legacy.token), { experience: 'legacy', question: null });
    for (let count = 0; count < 2; count++) {
      assert.deepEqual(await current(owner.token), { experience: 'proactive', question: null, questions: [] });
      assert.equal((await server.request(owner.token, '/visit', 'POST', visit)).status, 200);
    }
    assert.equal((await server.request(owner.token, '/visit', 'POST', { ...visit, displayed: true })).status, 400);
    assert.equal((await server.request(legacy.token, '/visit', 'POST', visit)).status, 404);
    assert.equal(await ProactiveQuestionState.countDocuments({ owner: owner.id }), 0);
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner.id }), 0);
    for (let attempt = 0; attempt < 20 && !(await ProductEvent.exists({ 'properties.visitId': visitId })); attempt++) await delay(10);
    assert.equal(await ProductEvent.countDocuments({ 'properties.visitId': visitId }), 1);
    const note = await Note.create({ userId: owner.id, content: '我打算把新人指导留在专业岗位的日程里。' });
    const prepared: PreparedQuestion = { id: newId(), text: '专业岗位能让你用什么方式带新人？', whyNow: '提到打算。',
      topicKey: 'career', angle: 'mentoring', evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 60_000),
    };
    await ProactiveQuestionState.create({ owner: owner.id, question: prepared });
    const getEvidence = (token: string) => server.request(token, `/${prepared.id}/evidence`);
    assert.equal((await current(owner.token)).question?.id, prepared.id);
    assert.equal((await getEvidence(other.token)).status, 404);
    const answer = (who: string) => answerProactiveQuestion({ userId: who, questionId: prepared.id, requestId: randomUUID(),
      messages: [{ role: 'user', content: '我想试着固定时间交流。' }], onChunk: () => assert.fail('invalid question should never produce a chunk'),
    });
    for (const invalidate of ['expired', 'deleted', 'revoked'] as const) {
      if (invalidate === 'expired') {
        await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { 'question.expiresAt': new Date(0) } });
      } else if (invalidate === 'deleted') {
        await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { question: prepared } });
        await Note.deleteOne({ _id: note._id, userId: owner.id });
      } else {
        await setAdminProactiveQuestionAccess(owner.id, false);
      }
      assert.equal((await current(owner.token)).question, null);
      assert.equal((await getEvidence(owner.token)).status, 404);
      await assert.rejects(answer(owner.id), { details: { code: 'QUESTION_UNAVAILABLE' } });
    }
  } finally { await server.close(); await cleanup(); }
});

test('B5 disabling or revoking the feature prevents queued work and fences an admitted result', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    for (const restriction of ['access', 'preference'] as const) {
      for (const changeDuringPreparation of [false, true]) {
        const owner = await account();
        const note = await Note.create({ userId: owner.id, content: '我考虑让新人先负责一次小型评审。' });
        let now = new Date();
        let preparations = 0;
        const turnOff = async () => {
          if (restriction === 'access') await setAdminProactiveQuestionAccess(owner.id, false);
          else assert.equal((await server.request(owner.token, '/preferences', 'PATCH', { automaticEnabled: false })).status, 200);
        };
        const options = {
          now: () => now,
          eligible: () => hasProactiveQuestionAccess(owner.id),
          prepare: async () => {
            preparations++;
            await turnOff();
            return { question: { id: newId(), text: '怎样让新人负责一次评审？', whyNow: '任务安排出现了变化。',
              topicKey: 'career', angle: 'responsibility', expiresAt: new Date(now.getTime() + 300_000),
              evidence: [{ noteId: note.id, excerpt: note.content, revision: 1 }],
            } };
          },
        };
        assert.equal(await prepareForAccount(owner.id, options), false);
        now = new Date(now.getTime() + 121_000);
        if (!changeDuringPreparation) await turnOff();
        assert.equal(await prepareForAccount(owner.id, options), false);
        assert.equal(preparations, Number(changeDuringPreparation));
        assert.equal(await readPreparedQuestion(owner.id, now), null);
        const state = await ProactiveQuestionState.findOne({ owner: owner.id }).lean();
        assert.equal(state?.epoch, 1);
        assert.equal(state?.lease, undefined);
      }
    }
  } finally { await server.close(); await cleanup(); }
});

test('C3 deleting a cited first-answer conversation withdraws the question for its owner', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const other = await account();
    const note = await Note.create({ userId: owner.id, content: '我最近开始多参与项目复盘。' });
    const answer = '我还在考虑怎样帮新人做复盘。';
    const conversation = await Chat.create({ userId: owner.id, title: '此前的主动提问', sourceMode: 'proactive_question', questionId: newId(),
      messages: [{ role: 'assistant', content: '你在带新人时最想帮他们做什么？' }, { role: 'user', content: answer }],
    });
    const questionId = newId();
    await ProactiveQuestionState.create({ owner: owner.id, question: { id: questionId,
      text: '项目复盘和帮新人复盘有什么不同？', whyNow: '笔记和回答都提到复盘。', topicKey: 'review', angle: 'comparison',
      evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 300_000),
      answerEvidence: [{ sessionId: conversation.id, messageId: String(conversation.messages[1]._id), excerpt: answer }],
    } });
    const request = () => server.request(owner.token, `/${questionId}/evidence`);
    const response = await request();
    assert.equal(response.status, 200);
    const { data } = await response.json() as { data: { sources: { sourceKind: string; excerpt: string }[] } };
    assert.deepEqual(data.sources.filter(source => source.sourceKind === 'answer').map(source => source.excerpt), [answer]);
    await assert.rejects(chatService.deleteSession(other.id, conversation.id), { statusCode: 404 });
    assert.equal((await request()).status, 200);
    await chatService.deleteSession(owner.id, conversation.id);
    assert.equal((await request()).status, 404);
    assert.equal(await readPreparedQuestion(owner.id, new Date()), null);
    assert.equal((await ProactiveQuestionState.findOne({ owner: owner.id }).lean())?.changedVersion, 1);
  } finally { await server.close(); await cleanup(); }
});

test('a full four-topic collection pauses generation and refills after its first question is answered', noteDiscoveryMongoTestOptions, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const note = await Note.create({ userId: owner.id, content: '我想每周带新人，也想保留时间游泳。' });
    let now = new Date();
    const question = (topicKey: string): PreparedQuestion => ({
      id: newId(), text: '这件事你想怎么安排？', whyNow: '你在笔记里提到了它。',
      topicKey, angle: 'time', evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }],
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    const first = question('mentoring');
    const followUps = ['swimming', 'weekends', 'reading'].map(question);
    await reconcileProactiveQuestionInput(owner.id, now);
    await ProactiveQuestionState.updateOne({ owner: owner.id }, {
      $set: { question: first, scannedVersion: 1 }, $unset: { dueAt: 1 },
    });
    let preparations = 0;
    const options = {
      now: () => now,
      eligible: async () => true,
      prepare: async () => {
        const candidate = followUps[preparations++];
        assert.ok(candidate, 'a full set should not dispatch another model call');
        return { question: candidate };
      },
    };
    for (let tick = 0; tick < 6 && preparations < followUps.length; tick++) {
      await prepareForAccount(owner.id, options);
      now = new Date(now.getTime() + 10 * 60_000);
    }
    const ready = await readQuestions(server, owner.token);
    assert.deepEqual(ready.questions.map(item => item.id), [first.id, ...followUps.map(item => item.id)]);
    assert.equal(ready.question?.id, first.id);
    assert.equal(ready.replacement, undefined);
    await ProactiveQuestionState.updateOne({ owner: owner.id }, { $inc: { changedVersion: 1 }, $set: { dueAt: now } });
    await prepareForAccount(owner.id, options);
    assert.equal(preparations, 3);

    t.mock.method(chatService, 'streamChat', async () => (async function* () { yield '可以从每周一次开始。'; })());
    await answerProactiveQuestion({ userId: owner.id, questionId: first.id, requestId: randomUUID(),
      messages: [{ role: 'user', content: '我想先约个固定时间。' }], onChunk: () => true,
    });
    assert.deepEqual((await readQuestions(server, owner.token)).questions.map(item => item.id), followUps.map(item => item.id));
    const refill = question('music');
    followUps.push(refill);
    now = new Date(now.getTime() + 10 * 60_000);
    await prepareForAccount(owner.id, options);
    const refilled = await readQuestions(server, owner.token);
    assert.equal(refilled.question?.id, followUps[0].id);
    assert.deepEqual(refilled.questions.map(item => item.id), followUps.map(item => item.id));
    assert.equal(preparations, 4);
  } finally { await server.close(); await cleanup(); }
});

test('reading an existing account surfaces valid prepared and legacy questions in order without modifying state', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const outsider = await account();
    const note = await Note.create({ userId: owner.id, content: '我想每周复盘一次，也想安排阅读和运动。' });
    const question = (topicKey: string): PreparedQuestion => ({
      id: newId(), text: `你怎么看待${topicKey}？`, whyNow: '你在日常笔记中记录了它。', topicKey, angle: 'past',
      evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 300_000),
    });
    const first = question('复盘');
    const second = question('阅读');
    const legacySpare = question('运动');
    const legacyPrevious = question('日程');
    const expired = { ...question('休假'), expiresAt: new Date(0) };
    const answered = question('学习');
    await Chat.create({ userId: owner.id, questionId: answered.id, sourceMode: 'proactive_question', title: answered.text,
      messages: [{ role: 'assistant', content: answered.text }, { role: 'user', content: '我已经答过了。' }] });
    const requestId = randomUUID();
    await ProactiveQuestionState.create({ owner: owner.id, question: first, preparedQuestions: [expired, second, answered],
      spareQuestion: legacySpare, replacement: { requestId, question: legacyPrevious }, feedback: [{
        action: 'replace', requestId, recoverableReplacement: true, questionId: legacyPrevious.id, questionText: legacyPrevious.text,
        topicKey: legacyPrevious.topicKey, angle: legacyPrevious.angle, createdAt: new Date(),
      }] });
    const snapshot = () => ProactiveQuestionState.findOne({ owner: owner.id }).lean();
    const before = await snapshot();
    for (let read = 0; read < 2; read++) {
      const ready = await readQuestions(server, owner.token);
      assert.equal(ready.question?.id, first.id);
      assert.deepEqual(ready.questions.map(item => item.id), [first.id, second.id, legacySpare.id, legacyPrevious.id]);
      assert.equal(ready.replacement, undefined);
    }
    assert.deepEqual(await snapshot(), before);
    assert.equal(await ProactiveQuestionRun.countDocuments({ userId: owner.id }), 0);
    assert.deepEqual((await readQuestions(server, outsider.token)).questions, []);
    assert.equal((await server.request(outsider.token, `/${second.id}/evidence`)).status, 404);
    for (const unavailable of [expired, answered]) {
      assert.equal((await server.request(owner.token, `/${unavailable.id}/evidence`)).status, 404);
    }
  } finally { await server.close(); await cleanup(); }
});

test('feedback or a first answer on a later question leaves its siblings available', noteDiscoveryMongoTestOptions, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const outsider = await account();
    const makeQuestion = async (topicKey: string, text: string): Promise<PreparedQuestion> => {
      const note = await Note.create({ userId: owner.id, title: topicKey, content: `我在笔记里聊过${topicKey}。` });
      return {
        id: newId(), text, topicKey, whyNow: note.content, angle: 'past',
        evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 300_000),
      };
    };
    const first = await makeQuestion('晨跑', '晨跑有什么让你开心的地方？');
    const second = await makeQuestion('阅读', '你想养成怎样的阅读习惯？');
    const third = await makeQuestion('游泳', '你想什么时候去游泳？');
    await ProactiveQuestionState.create({ owner: owner.id, question: first, preparedQuestions: [second, third] });
    const secondEvidence = await server.request(owner.token, `/${second.id}/evidence`);
    assert.equal(secondEvidence.status, 200);
    const body = await secondEvidence.json() as { data: { sources: { noteId: string }[] } };
    assert.deepEqual(body.data.sources.map(source => source.noteId), [second.evidence[0].noteId]);
    const requestId = randomUUID();
    const disclose = () => server.request(owner.token, `/${third.id}/feedback`, 'POST', { action: 'incorrect', requestId });
    assert.equal((await disclose()).status, 200);
    assert.equal((await disclose()).status, 200);
    assert.deepEqual((await readQuestions(server, owner.token)).questions.map(item => item.id), [first.id, second.id]);

    const ask = (userId: string) => answerProactiveQuestion({ userId, questionId: second.id, requestId: randomUUID(),
      messages: [{ role: 'user', content: '每天晚上读十分钟。' }], onChunk: () => true,
    });
    await assert.rejects(ask(outsider.id), { details: { code: 'QUESTION_UNAVAILABLE' } });
    t.mock.method(chatService, 'streamChat', async (messages: unknown) => {
      assert.deepEqual(messages, [
        { role: 'assistant', content: second.text }, { role: 'user', content: '每天晚上读十分钟。' },
      ]);
      return (async function* () { yield '可以先选一本薄一点的书。'; })();
    });
    await ask(owner.id);
    assert.deepEqual((await readQuestions(server, owner.token)).questions.map(item => item.id), [first.id]);
    assert.equal((await server.request(owner.token, `/${second.id}/evidence`)).status, 404);
    const saved = await Chat.findOne({ userId: owner.id, questionId: second.id }).lean();
    assert.equal(saved?.messages[0].content, second.text);
    assert.equal((await server.request(owner.token, '/restore', 'POST', { requestId })).status, 200);
    assert.deepEqual((await readQuestions(server, owner.token)).questions.map(item => item.id).sort(), [first.id, third.id].sort());
  } finally { await server.close(); await cleanup(); }
});

test('an inconclusive spare attempt gets another archive page without replacing the current question', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const previous = config.AGENT_USAGE_LIMITS_DISABLED;
  try {
    config.AGENT_USAGE_LIMITS_DISABLED = true;
    const owner = await account();
    const note = await Note.create({ userId: owner.id, content: '我想给游泳练习留出一点时间。' });
    let now = new Date();
    const current = { id: newId(), savedTextOnly: true, text: '现在想聊哪件事？', whyNow: '已恢复的问题。',
      topicKey: 'reading', angle: 'time', evidence: [], expiresAt: new Date(now.getTime() + 86_400_000) };
    await ProactiveQuestionState.create({ owner: owner.id, question: current });
    const options = { now: () => now, eligible: async () => true,
      prepare: async () => ({ question: null, reason: 'thin_evidence' as const, archiveCursor: note.id }) };
    await prepareForAccount(owner.id, options);
    now = new Date(now.getTime() + 120_000);
    assert.equal(await prepareForAccount(owner.id, options), true);
    const retry = await ProactiveQuestionState.findOne({ owner: owner.id }).lean();
    assert.ok(retry?.dueAt);
    assert.equal(retry.archiveCursor, note.id);
    assert.equal(retry.question?.id, current.id);
    now = retry.dueAt;
    assert.equal(await prepareForAccount(owner.id, options), true);
    assert.equal((await ProactiveQuestionState.findOne({ owner: owner.id }).lean())?.dueAt, undefined);
  } finally { config.AGENT_USAGE_LIMITS_DISABLED = previous; await cleanup(); }
});

test('an expired current question is replaced by a valid spare without another model request', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const owner = await account();
    const note = await Note.create({ userId: owner.id, content: '我想为游泳留出固定时间。' });
    const now = new Date();
    const spare = {
      id: newId(), text: '你希望什么时候去游泳？', whyNow: '你写过想为游泳留时间。', topicKey: 'swimming', angle: 'time',
      evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(now.getTime() + 86_400_000),
    };
    const expired = { ...spare, id: newId(), topicKey: 'reading', expiresAt: now };
    await ProactiveQuestionState.create({ owner: owner.id, question: expired, spareQuestion: spare });
    await prepareForAccount(owner.id, { now: () => now, eligible: async () => true, prepare: async () => assert.fail('reuse the prepared spare') });
    assert.equal((await readPreparedQuestion(owner.id, now))?.id, spare.id);
    const state = await ProactiveQuestionState.findOne({ owner: owner.id }).lean();
    assert.equal(state?.spareQuestion, undefined);
    assert.ok(state?.dueAt);
  } finally { await cleanup(); }
});

test('an old client can undo an explicit replacement without exposing its recovery panel in the question collection', noteDiscoveryMongoTestOptions, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const outsider = await account();
    const note = await Note.create({ userId: owner.id, content: '岗位选择记录里提到我想固定带新人。' });
    const newQuestion = (text: string) => ({
      id: newId(), text, whyNow: '已有相关记录。', topicKey: text, angle: 'fixture',
      evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }],
      expiresAt: new Date(Date.now() + 300_000),
    });
    const first = newQuestion('你希望怎样带新人？');
    const second = newQuestion('你希望保留多少专业工作时间？');
    await ProactiveQuestionState.create({ owner: owner.id, question: first });
    const read = (token = owner.token) => readQuestions(server, token);
    const replace = (requestId: string) => server.request(owner.token, '/' + first.id + '/feedback', 'POST', { action: 'replace', requestId });
    const restore = (requestId: string, token = owner.token) => server.request(token, '/restore', 'POST', { requestId });
    const requestId = randomUUID();
    const reply = await replace(requestId);
    assert.equal(reply.status, 200);
    assert.equal((await read()).replacement, undefined);
    assert.deepEqual((await read()).questions, []);
    assert.equal((await read(outsider.token)).replacement, undefined);
    assert.equal((await restore(requestId, outsider.token)).status, 404);

    await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { question: second } });
    assert.equal((await read()).question?.id, second.id);
    assert.equal((await read()).replacement, undefined);
    assert.equal((await restore(requestId)).status, 200);
    assert.equal((await restore(requestId)).status, 200, 'lost responses replay a completed undo');
    assert.deepEqual((await read()).questions.map(item => item.id).sort(), [first.id, second.id].sort());
    assert.equal((await read()).replacement, undefined);
    assert.equal((await server.request(owner.token, '/' + first.id + '/evidence')).status, 200);
    const againRequest = randomUUID();
    const again = await replace(againRequest);
    assert.equal(again.status, 200);
    const result = await again.json() as { data: { question?: { id: string } } };
    assert.equal(result.data.question?.id, second.id);

    // A changed source may no longer expose a parked question or restore it.
    await Note.updateOne({ _id: note._id }, { $inc: { revision: 1 } });
    assert.equal((await read()).replacement, undefined);
    assert.deepEqual((await read()).questions, []);
    assert.equal((await restore(againRequest)).status, 404);

    const fresh = newQuestion('你想先尝试哪一种带新人方式？');
    fresh.evidence[0].revision = 2;
    await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { question: fresh } });
    const freshRequestId = randomUUID();
    assert.equal((await server.request(owner.token, '/' + fresh.id + '/feedback', 'POST',
      { action: 'replace', requestId: freshRequestId })).status, 200);
    assert.equal((await restore(freshRequestId)).status, 200);
    t.mock.method(chatService, 'streamChat', async () => (async function* () { yield '可以从定期复盘开始。'; })());
    await answerProactiveQuestion({ userId: owner.id, questionId: fresh.id, requestId: randomUUID(),
      messages: [{ role: 'user', content: '我想从每周回顾开始。' }], onChunk: () => true });
    const saved = await Chat.findOne({ userId: owner.id, questionId: fresh.id }).lean();
    assert.equal(saved?.messages[0].content, fresh.text);
    assert.equal(saved?.messages[1].content, '我想从每周回顾开始。');
  } finally { await server.close(); await cleanup(); }
});

test('undoing incorrect or resolved feedback keeps all four questions prepared in the meantime', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    for (const action of ['incorrect', 'resolved'] as const) {
      const owner = await account();
      const note = await Note.create({ userId: owner.id, content: '我想留出固定时间帮新人处理问题。' });
      const question = {
        id: newId(), text: '你想留出多少时间帮新人？', whyNow: '笔记里提到了一项安排。',
        topicKey: 'career', angle: 'time',
        evidence: [{ noteId: note.id, revision: 1, excerpt: note.content }], expiresAt: new Date(Date.now() + 300_000),
      };
      const next = { ...question, id: newId(), text: '你在工作里最想尝试什么？', topicKey: 'projects', angle: 'goals' };
      const others = ['阅读', '出行', '运动'].map(topicKey => ({
        ...question, id: newId(), text: `你想怎样安排${topicKey}？`, topicKey,
      }));
      await ProactiveQuestionState.create({ owner: owner.id, question });
      const requestId = randomUUID();
      const submit = () => server.request(owner.token, '/' + question.id + '/feedback', 'POST', { action, requestId });
      const read = async (path: string) => (await (await server.request(owner.token, path)).json() as {
        data: { replacement?: unknown; question?: { id: string }; feedback?: unknown[] };
      }).data;
      const feedback = await submit();
      assert.equal(feedback.status, 200);
      const expected = { requestId, action, text: question.text, canRestore: true };
      assert.deepEqual((await feedback.json() as { data: { replacement: unknown } }).data.replacement, expected);
      assert.deepEqual((await read('/current')).replacement, expected);
      await ProactiveQuestionState.updateOne({ owner: owner.id }, { $set: { question: next, preparedQuestions: others } });
      assert.equal((await read('/current')).question?.id, next.id);
      const restore = () => server.request(owner.token, '/restore', 'POST', { requestId });
      assert.equal((await restore()).status, 200);
      assert.equal((await restore()).status, 200);
      const ready = await readQuestions(server, owner.token);
      assert.deepEqual(ready.questions.map(item => item.id).sort(), [question.id, next.id, ...others.map(item => item.id)].sort());
      assert.equal((await read('/current')).replacement, undefined);
      assert.deepEqual((await read('/preferences')).feedback, []);
      assert.equal((await submit()).status, 200);
      assert.deepEqual((await read('/preferences')).feedback, []);
    }
  } finally { await server.close(); await cleanup(); }
});

test('old incorrect feedback opens and saves a text-only proactive conversation', noteDiscoveryMongoTestOptions, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  const server = await serveChat();
  try {
    const owner = await account();
    const other = await account();
    const requestId = randomUUID();
    const questionId = newId();
    const text = '此前标记前提不对的问题';
    await ProactiveQuestionState.create({ owner: owner.id, feedback: [{ action: 'incorrect', questionId, questionText: text, requestId }] });
    const response = await server.request(owner.token, '/current');
    assert.deepEqual((await response.json() as { data: unknown }).data, { experience: 'proactive', question: null, questions: [],
      replacement: { requestId, action: 'incorrect', text, canRestore: true, savedTextOnly: true },
    });
    assert.equal((await server.request(other.token, '/restore', 'POST', { requestId })).status, 404);
    const restored = await server.request(owner.token, '/restore', 'POST', { requestId });
    assert.equal(restored.status, 200);
    const body = await restored.json() as { data: { question: { id: string; savedTextOnly: boolean; sourceNotes: unknown[] } } };
    assert.equal(body.data.question.id, questionId);
    assert.equal(body.data.question.savedTextOnly, true);
    assert.deepEqual(body.data.question.sourceNotes, []);
    assert.equal((await server.request(owner.token, '/restore', 'POST', { requestId })).status, 200);
    t.mock.method(chatService, 'streamChat', async (messages: unknown, userId: string, source: unknown, snapshots: unknown, priorAnswers: unknown) => {
      assert.equal(userId, owner.id);
      assert.equal(source, undefined);
      assert.deepEqual(snapshots, []);
      assert.deepEqual(priorAnswers, []);
      assert.deepEqual(messages, [{ role: 'assistant', content: text }, { role: 'user', content: '现在想回答。' }]);
      return (async function* () { yield '我们可以从这个问题聊起。'; })();
    });
    const answer = { userId: owner.id, questionId, requestId: randomUUID(),
      messages: [{ role: 'user' as const, content: '现在想回答。' }], onChunk: () => true };
    const result = await answerProactiveQuestion(answer);
    assert.equal((await answerProactiveQuestion(answer)).session._id.toString(), result.session._id.toString());
    assert.equal(await Chat.countDocuments({ userId: owner.id, questionId }), 1);

    const oldSwap = { action: 'replace', questionId: newId(), questionText: '此前换下的问题', requestId: randomUUID(), createdAt: new Date() };
    await ProactiveQuestionState.create({ owner: other.id, feedback: [oldSwap] });
    const migrated = await readQuestions(server, other.token);
    assert.equal(migrated.replacement, undefined);
    assert.deepEqual(migrated.questions.map(item => ({ id: item.id, text: item.text, savedTextOnly: item.savedTextOnly })),
      [{ id: oldSwap.questionId, text: oldSwap.questionText, savedTextOnly: true }]);
    assert.equal((await server.request(other.token, '/restore', 'POST', { requestId: oldSwap.requestId })).status, 200);
  } finally { await server.close(); await cleanup(); }
});
