import { Document, Types } from 'mongoose';
import type { ChatSourceSnapshot } from './chatSource';

export type EmbeddingMetadataModality = 'text' | 'image' | 'image_text';

export interface INoteEmbeddingImageExtension {
  assetIds?: string[];
}

export interface INoteEmbeddingMetadata {
  provider: string;
  model: string;
  dimension: number;
  modality: EmbeddingMetadataModality;
  updatedAt: Date;
  image: INoteEmbeddingImageExtension | null;
}

export type NoteArtifactStatus = 'missing' | 'pending' | 'ready' | 'failed';

export interface INoteArtifactState {
  status: NoteArtifactStatus;
  sourceRevision: number;
  attemptedAt?: Date;
  errorCode?: string;
}

export interface INoteEnrichmentState {
  meta: INoteArtifactState;
  embedding: INoteArtifactState;
  recommendations: INoteArtifactState;
}

export interface IMessage {
  role: 'user' | 'assistant';
  content: string;
  noteTurnRequestId?: string;
  sourceSnapshot?: ChatSourceSnapshot;
  sourceSnapshots?: ChatSourceSnapshot[];
}

export interface IRelatedNote {
  noteId: Types.ObjectId;
  title?: string;
  content?: string;
  excerpt?: string;
  sourceType?: 'text' | 'image' | 'mixed';
  imageCount?: number;
  firstImageSrc?: string;
  createdAtSource?: 'note';
  score?: number;
  matchType?: string;
  reason?: string;
  createdAt?: Date;
}

export interface IChat extends Document {
  userId: Types.ObjectId;
  title: string;
  messages: IMessage[];
  sourceMode?: 'single_note' | 'multi_note_discovery' | 'proactive_question';
  discoveryId?: Types.ObjectId;
  selectedSourceIds?: Types.ObjectId[];
  sourceNoteId?: Types.ObjectId | string;
  relatedNotes?: IRelatedNote[];
  createdAt: Date;
  updatedAt: Date;
}

export interface INote extends Document {
  userId: Types.ObjectId;
  content: string;
  contentJson?: Record<string, unknown>;
  contentText?: string;
  title?: string;
  titleOrigin?: 'default' | 'user';
  summary?: string;
  concepts?: string[];
  recommendCache?: Record<string, unknown>;
  keywords?: string[];
  keywordsOrigin?: 'default' | 'user';
  embedding?: number[];
  embeddingMetadata?: INoteEmbeddingMetadata | null;
  revision: number;
  enrichment?: INoteEnrichmentState;
  frostThawedAt?: Date | null;
  frostMelted?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IUserProfile extends Document {
  userId: Types.ObjectId;
  interests: { topic: string; score: number; lastUpdated: Date }[];
  expertise: { area: string; level: 'Beginner' | 'Intermediate' | 'Advanced' | 'Expert' }[];
  goals: { description: string; timeframe: 'Short-term' | 'Long-term'; status: 'Active' | 'Completed' | 'Abandoned'; createdAt: Date }[];
  preferences: {
    communicationStyle: string;
    contentFocus: string[];
    feedbackMode: 'Gentle' | 'Direct';
  };
  summary: string;
  analysisStatus: 'idle' | 'queued' | 'running' | 'ready' | 'failed';
  analysisVersion: number;
  analysisRequestedAt: Date | null;
  analysisStartedAt: Date | null;
  analysisError: string;
  lastAnalyzedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
