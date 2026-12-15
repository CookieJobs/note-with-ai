import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Types } from 'mongoose';
import ProductEvent from '../models/ProductEvent';
import { Note } from '../models/Note';
import { importNote } from '../services/noteImport';
import { noteService } from '../services/noteService';
import { noteWriteModule } from '../services/NoteUpdateOrchestrator';
import { noteDiscoveryScheduleService } from '../services/noteDiscoveryScheduleService';
import { connectNoteDiscoveryTestMongo, noteDiscoveryMongoTestOptions } from './noteDiscoveryTestMongo';

const owner = String(new Types.ObjectId());
const sample = { expectedUserId: owner, title: '原来的标题', text: '第一行\r\n\r\n![旧图](https://example.invalid/photo)', date: '2024-02-29' };

it('rejects malformed imports, account changes and future dates before persistence', async () => {
  for (const changed of [{ text: '  ' }, { text: 'a'.repeat(50001) }, { date: '2025-02-29' },
    { date: '2999-01-01' }, { expectedUserId: 'other' }, { userId: owner }, { createdAt: '2021-01-01' }]) {
    await assert.rejects(importNote(owner, { ...sample, ...changed }), { statusCode: 400 });
  }
});

it('preserves dates, scopes deduplication to the account and schedules writes once', noteDiscoveryMongoTestOptions, async () => {
  const cleanup = await connectNoteDiscoveryTestMongo('worker');
  try {
    const events = mock.method(ProductEvent, 'create');
    const scheduled = mock.method((noteWriteModule as any).scheduler, 'schedule', () => undefined);
    const changed = mock.method(noteDiscoveryScheduleService, 'scheduleChanged', async () => undefined);
    const results = await Promise.all([importNote(owner, sample), importNote(owner, sample)]);
    assert.equal(results[0].noteId, results[1].noteId);
    assert.equal(results.filter(row => row.duplicate).length, 1);
    assert.equal(scheduled.mock.callCount(), 3);
    assert.equal(changed.mock.callCount(), 1);
    const other = String(new Types.ObjectId());
    assert.notEqual((await importNote(other, { ...sample, expectedUserId: other })).noteId, results[0].noteId);
    const page = await noteService.getNotesPage(owner, { q: '第一行' });
    assert.equal(page.notes.length, 1);
    const [note] = page.notes;
    assert.equal(note.createdAt, '2024-02-28T16:00:00.000Z');
    assert.equal(note.frostLayers, 0);
    assert.equal(note.revision, 1);
    assert.equal('importFingerprint' in note, false);
    assert.equal((note.contentJson as any).content[2].content[0].type, 'text');
    assert.deepEqual((await noteService.getNotesCalendar(owner, '2024-02')).days, [{ date: '2024-02-29', count: 1 }]);
    await Note.updateOne({ _id: note._id }, { $set: { title: '改过的标题' } });
    assert.equal((await importNote(owner, sample)).duplicate, true);
    assert.equal((await noteService.getNote(owner, note._id)).title, '改过的标题');
    await Note.deleteOne({ _id: note._id });
    assert.equal((await importNote(owner, sample)).duplicate, false);
    // Wait for best-effort writes before dropping the isolated database.
    await Promise.all(events.mock.calls.map(call => call.result));
    assert.equal(await ProductEvent.countDocuments({ name: 'note_imported', userId: owner }), 2);
    assert.equal(await ProductEvent.countDocuments({ name: 'note_created' }), 0);
  } finally { mock.restoreAll(); await cleanup(); }
});
