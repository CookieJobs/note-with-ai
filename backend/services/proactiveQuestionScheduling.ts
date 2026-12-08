import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { Note } from '../models/Note';
import { ProactiveQuestionState, ProactiveQuestionSweep } from '../models/ProactiveQuestionState';
import { chatNoteSourceFields } from './chatNoteContextService';
import { DiscoverySourceError, discoverySourceFromSavedNote } from './noteDiscoveryEvidenceService';
import { findProactiveQuestionAccounts } from './proactiveQuestionRollout';
import { ensureProactiveQuestionState } from './proactiveQuestionStore';

const CACHE_VERSION = 2;
const NOTE_BATCH_SIZE = 128;
const PROBE_INTERVAL_MS = 30_000;

type NoteRevision = {
  _id: Types.ObjectId;
  revision?: number;
  proactiveQuestionDigest?: { version: number; revision: number; digest: string | null };
};

function isCurrentDigest(note: NoteRevision) {
  return note.proactiveQuestionDigest?.version === CACHE_VERSION
    && note.proactiveQuestionDigest.revision === (note.revision ?? 1);
}

async function fingerprint(owner: string, readLegacy: boolean) {
  const notes = Note.find({ userId: owner }).sort({ _id: 1 })
    .select({ _id: 1, revision: 1, proactiveQuestionDigest: 1 }).lean<NoteRevision[]>().cursor();
  const current = createHash('sha256');
  const legacy = readLegacy ? createHash('sha256') : undefined;
  let hasText = false;

  for await (const batch of noteBatches(notes)) {
    const missing = batch.filter(note => readLegacy || !isCurrentDigest(note));
    const sources = new Map<string, { revision: number; digest: string | null; legacyInput?: string }>();
    if (missing.length) {
      const records = await Note.find({ userId: owner, _id: { $in: missing.map(note => note._id) } }).select(chatNoteSourceFields);
      for (const note of records) {
        let legacyInput: string | undefined;
        try {
          const source = discoverySourceFromSavedNote(note);
          legacyInput = JSON.stringify([source.noteId, source.title, source.contentText.replace(/\s+/gu, ' ').trim()]);
        } catch (error) {
          if (!(error instanceof DiscoverySourceError) || error.code === 'read_failed') throw error;
        }
        sources.set(String(note._id), { revision: note.revision, legacyInput,
          digest: legacyInput === undefined ? null : createHash('sha256').update(legacyInput).digest('hex') });
      }

      const writes = missing.flatMap(note => {
        const source = sources.get(String(note._id));
        if (!source || (isCurrentDigest(note) && note.revision === source.revision)) return [];
        return [{ updateOne: {
          filter: { _id: note._id, userId: owner, discoveryDeletedAt: { $exists: false },
            revision: source.revision === 1 ? { $in: [1, null] } : source.revision },
          update: { $set: { proactiveQuestionDigest: { version: CACHE_VERSION, revision: source.revision, digest: source.digest } } },
          timestamps: false,
        } }];
      });
      if (writes.length) await Note.bulkWrite(writes, { ordered: false });
    }

    for (const note of batch) {
      const source = sources.get(String(note._id));
      const digest = source ? source.digest : isCurrentDigest(note) ? note.proactiveQuestionDigest?.digest : null;
      if (!digest) continue;
      hasText = true;
      current.update(JSON.stringify([String(note._id), digest]));
      if (source?.legacyInput) legacy?.update(source.legacyInput);
    }
  }
  return { hash: hasText ? current.digest('hex') : null, legacyHash: hasText ? legacy?.digest('hex') : null };
}

async function* noteBatches(notes: AsyncIterable<NoteRevision>): AsyncGenerator<NoteRevision[]> {
  let batch: NoteRevision[] = [];
  for await (const note of notes) {
    batch.push(note);
    if (batch.length === NOTE_BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

/** Periodic metadata reconciliation compensates for missed note write notifications. */
export async function reconcileProactiveQuestionInput(owner: string, now: Date) {
  await ensureProactiveQuestionState(owner);
  const state = await ProactiveQuestionState.findOne({ owner }).select('automaticEnabled inputHash inputHashVersion changedVersion epoch').lean();
  if (!state?.automaticEnabled) return;
  const migrating = state.inputHashVersion !== CACHE_VERSION;
  const { hash, legacyHash } = await fingerprint(owner, migrating && state.inputHash != null);
  if (!migrating && state.inputHash === hash) return;
  const filter = { owner, automaticEnabled: true, epoch: state.epoch, changedVersion: state.changedVersion,
    inputHashVersion: state.inputHashVersion ?? null };
  const nextFingerprint = { inputHash: hash, inputHashVersion: CACHE_VERSION };
  if (migrating && (state.inputHash == null ? hash == null : state.inputHash === legacyHash)) {
    // A digest format change alone must not enqueue paid work for existing users.
    await ProactiveQuestionState.updateOne(filter, { $set: nextFingerprint });
    return;
  }
  await ProactiveQuestionState.updateOne(filter, {
    $set: { ...nextFingerprint, failureCount: 0, ...(hash ? { dueAt: new Date(now.getTime() + 120_000) } : { preparedQuestions: [] }) },
    $inc: { changedVersion: 1 },
    $unset: { deferredReason: 1, ...(!hash ? { dueAt: 1, question: 1, spareQuestion: 1, refillForQuestionId: 1 } : {}) },
  });
}

export async function claimProactiveQuestionProbeBatch(limit: number): Promise<string[]> {
  const id = 'account-scan';
  const sweep = await ProactiveQuestionSweep.findById(id).lean();
  let accounts = await findProactiveQuestionAccounts(limit, sweep?.after);
  if (!accounts.length && sweep?.after) accounts = await findProactiveQuestionAccounts(limit);
  if (!accounts.length) return [];
  const advanced = await ProactiveQuestionSweep.updateOne(
    { _id: id, revision: sweep?.revision ?? null },
    { $set: { after: accounts[accounts.length - 1]._id, revision: (sweep?.revision ?? 0) + 1 } },
    { upsert: !sweep },
  ).catch(error => {
    if ((error as { code?: number }).code === 11000) return null;
    throw error;
  });
  return advanced && (advanced.matchedCount || advanced.upsertedCount) ? accounts.map(account => String(account._id)) : [];
}

export async function claimProactiveQuestionProbe(owner: string, now: Date) {
  await ensureProactiveQuestionState(owner);
  const claimed = await ProactiveQuestionState.updateOne({ owner, automaticEnabled: true,
    $or: [{ probeAfter: null }, { probeAfter: { $lte: now } }],
  }, { $set: { probeAfter: new Date(now.getTime() + PROBE_INTERVAL_MS) } });
  return claimed.modifiedCount === 1;
}
