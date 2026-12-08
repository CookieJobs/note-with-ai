import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { Note } from '../models/Note';
import User from '../models/User';
import { ProactiveQuestionState } from '../models/ProactiveQuestionState';
import { prepareForAccount } from '../services/proactiveQuestionWorker';
import { claimProactiveQuestionProbe, claimProactiveQuestionProbeBatch, reconcileProactiveQuestionInput } from '../services/proactiveQuestionScheduling';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

const initial = new Date('2026-12-05T01:00:00Z');
const fixtureText = '最近发现带新人和做管理是两种选择。';

test('B2/B6: incremental source fingerprint preserves schedule across format, frost and old-hash migration', noteDiscoveryMongoTestOptions, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const owner = new Types.ObjectId().toHexString();
    const note = await Note.create({ userId: owner, title: '带新人', content: fixtureText, contentText: fixtureText });
    const legacy = createHash('sha256').update(JSON.stringify([note.id, '带新人', fixtureText])).digest('hex');
    await ProactiveQuestionState.create({ owner, inputHash: legacy, scannedVersion: 4, changedVersion: 4 });
    let bodyReads = 0;
    const originalFind = Note.collection.find.bind(Note.collection);
    t.mock.method(Note.collection, 'find', (filter: unknown, options?: { projection?: { content?: number } }) => {
      if (options?.projection?.content) bodyReads++;
      return originalFind(filter as never, options);
    });
    let now = initial;
    let runs = 0;
    const probe = () => prepareForAccount(owner, {
      eligible: async () => true, now: () => now,
      prepare: async () => { runs++; return { question: null, reason: 'thin_evidence' }; },
    });
    assert.equal(await probe(), false);
    const migrated = await ProactiveQuestionState.findOne({ owner }).lean();
    assert.equal(migrated?.changedVersion, 4);
    assert.notEqual(migrated?.inputHash, legacy);
    assert.equal(bodyReads, 1);
    await probe();
    assert.equal(bodyReads, 1, 'a warm account probe reads only note metadata');

    await Note.updateOne({ _id: note._id, userId: owner }, { $set: { frostMelted: true } }, { timestamps: false });
    await probe();
    assert.equal(bodyReads, 1, 'melting frost does not invalidate the text fingerprint');
    await Note.updateOne({ _id: note._id, userId: owner }, { $set: { content: fixtureText, contentText: fixtureText,
      contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: fixtureText, marks: [{ type: 'bold' }] }] }] },
    }, $inc: { revision: 1 } });
    await probe();
    assert.equal(bodyReads, 2);
    assert.equal((await ProactiveQuestionState.findOne({ owner }).lean())?.changedVersion, 4);

    // Bare database writes simulate committed route saves whose scheduling notification was lost.
    const changed = '我更想留在专业岗，每周也可以带新人。';
    await Note.collection.updateOne({ _id: note._id }, { $set: { content: changed, contentText: changed }, $inc: { revision: 1 } });
    await Note.create({ userId: owner, content: '新的第二篇笔记。' });
    assert.equal(await probe(), false);
    assert.equal(bodyReads, 3, 'one batched body read resolves both changed sources');
    now = new Date(now.getTime() + 120_000);
    assert.equal(await probe(), true);
    assert.equal(await probe(), false);
    assert.equal(runs, 1);
    assert.equal(bodyReads, 3, 'warm pre-publication confirmation also reads metadata only');

    await Note.deleteOne({ _id: note._id, userId: owner });
    await probe();
    assert.equal(bodyReads, 3, 'deleting one note only changes the manifest');
    assert.equal((await ProactiveQuestionState.findOne({ owner }).lean())?.changedVersion, 6);
  } finally { await cleanup(); }
});

test('B4: batch claims traverse only eligible accounts, with a fenced cursor and no duplicate owners in a batch', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    await ProactiveQuestionState.createIndexes();
    const ids = Array.from({ length: 22 }, () => new Types.ObjectId());
    await User.collection.insertMany(ids.map((_id, index) => ({
      _id, email: `${_id}@schedule-fixture.invalid`, isActive: index !== 5, proactiveQuestionAccess: index !== 12,
    })));
    const expected = ids.filter((_id, index) => index !== 5 && index !== 12).map(String);
    const first = await claimProactiveQuestionProbeBatch(8);
    const sameOwner = await Promise.all(first.slice(0, 1).flatMap(owner =>
      [claimProactiveQuestionProbe(owner, initial), claimProactiveQuestionProbe(owner, initial)]));
    assert.equal(sameOwner.filter(Boolean).length, 1);
    assert.equal(await claimProactiveQuestionProbe(first[0], new Date(initial.getTime() + 30_000)), true);
    assert.deepEqual(first, expected.slice(0, 8));
    const contenders = await Promise.all([claimProactiveQuestionProbeBatch(8), claimProactiveQuestionProbeBatch(8)]);
    const middle = contenders.flat().map(String).sort();
    assert.deepEqual(middle, expected.slice(8, 8 + middle.length));
    assert.ok(middle.length >= 8);
    const last = await claimProactiveQuestionProbeBatch(8);
    assert.deepEqual(last, middle.length === 8 ? expected.slice(16) : expected.slice(0, 8));
    const onlyTen = await claimProactiveQuestionProbeBatch(64);
    assert.equal(new Set(onlyTen).size, onlyTen.length);
    assert.ok(onlyTen.every(id => expected.includes(id)));
  } finally { await cleanup(); }
});

test('scale: 64 eligible accounts with 128 notes each reuse stable fingerprints', {
  skip: noteDiscoveryMongoTestOptions.skip || (process.env.PROACTIVE_QUESTION_SCALE_TEST !== '1' && 'Set PROACTIVE_QUESTION_SCALE_TEST=1'),
}, async t => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const owners = Array.from({ length: 64 }, () => new Types.ObjectId());
    const sourceCount = 128;
    const body = fixtureText.repeat(12);
    await User.collection.insertMany(owners.map(_id => ({ _id, email: `${_id}@scale-fixture.invalid`,
      proactiveQuestionAccess: true, isActive: true })));
    const entries = owners.flatMap(userId => Array.from({ length: sourceCount }, (_, index) => ({
      _id: new Types.ObjectId(), userId, content: body + index, contentText: body + index,
      title: '选题压测', revision: 1, createdAt: initial, updatedAt: initial,
    })));
    await Note.collection.insertMany(entries);
    await Promise.all([Note.init(), ProactiveQuestionState.init(), User.init()]);
    let bodyRows = 0;
    const originalFind = Note.collection.find.bind(Note.collection);
    t.mock.method(Note.collection, 'find', (filter: { _id?: { $in?: unknown[] } }, options?: { projection?: { content?: number } }) => {
      if (options?.projection?.content) bodyRows += filter._id?.$in?.length ?? 0;
      return originalFind(filter as never, options);
    });
    const pass = async () => {
      const started = performance.now();
      const before = bodyRows;
      const scanned: string[] = [];
      for (let i = 0; i < owners.length; i += 8) {
        const batch = await claimProactiveQuestionProbeBatch(8);
        assert.equal(batch.length, 8);
        scanned.push(...batch);
        for (let j = 0; j < batch.length; j += 3) {
          await Promise.all(batch.slice(j, j + 3).map(owner => reconcileProactiveQuestionInput(owner, initial)));
        }
      }
      assert.equal(new Set(scanned).size, owners.length);
      return { ms: Math.round(performance.now() - started), bodyRows: bodyRows - before };
    };
    const cold = await pass();
    const warm = await pass();
    await Note.collection.bulkWrite(entries.filter((_, index) => index % sourceCount === 0).map(({ _id }) => ({
      updateOne: { filter: { _id }, update: { $set: { contentText: fixtureText + '变更。' }, $inc: { revision: 1 } } },
    })));
    const afterEdit = await pass();
    assert.equal(cold.bodyRows, entries.length);
    assert.equal(warm.bodyRows, 0);
    assert.equal(afterEdit.bodyRows, owners.length);
    assert.equal(await ProactiveQuestionState.countDocuments({ changedVersion: 2 }), owners.length);
    t.diagnostic(JSON.stringify({ accounts: owners.length, notes: entries.length, cold, warm, afterEdit }));
  } finally { await cleanup(); }
});
