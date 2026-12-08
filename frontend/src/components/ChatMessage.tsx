/*
Input: 聊天消息、开场笔记上下文、单篇或多篇实际来源快照与旧版讨论笔记
Output: 用统一品牌标识 AI 回答与历史开场；绑定笔记已在屏上时不重复来源，仅在需要处保留当轮原文
Pos: 前端聊天消息呈现组件
Note: 一旦我被更新，务必更新我的开头注释，以及所属的文件夹的 README
*/
import React from 'react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChevronRight } from 'lucide-react';
import styles from './ChatMessage.module.scss';
import { IRelatedNote, ISourceSnapshot } from '../types';
import { noteReferenceDisplay } from '../utils/noteReference';
import ChatOpeningNote from './ChatOpeningNote';
import BrandIcon from './brand/BrandIcon';

interface ChatMessageProps {
  role: 'user' | 'assistant';
  content: string;
  sourceSnapshot?: ISourceSnapshot;
  sourceSnapshots?: ISourceSnapshot[];
  sourceExcerpts?: boolean;
  relatedNotes?: IRelatedNote[];
  openingNote?: IRelatedNote;
  /** Session-bound note. Its evidence is repeated only where the note itself is out of view. */
  boundNoteId?: string;
  /** The bound note is already open beside the conversation, so per-answer evidence is redundant. */
  boundNoteVisible?: boolean;
  searchingNotes?: boolean;
  isLoading?: boolean;
}

export default function ChatMessage({ role, content, sourceSnapshot, sourceSnapshots, sourceExcerpts, relatedNotes, openingNote, boundNoteId, boundNoteVisible, isLoading }: ChatMessageProps) {
  const isUser = role === 'user';
  const discussionNote = !isUser && !sourceSnapshot && !sourceSnapshots?.length
    ? openingNote ?? relatedNotes?.find(note => note.matchType === 'care_source' && (note.noteId || note.id))
    : undefined;
  const snapshots = sourceSnapshots?.length ? sourceSnapshots : sourceSnapshot ? [sourceSnapshot] : [];

  const sourceTextLabel = sourceExcerpts ? '本次使用的笔记摘录' : '本次使用的笔记原文';

  return (
    <div className={styles.messageWrapper}>
      {discussionNote && <ChatOpeningNote key={discussionNote.noteId || discussionNote.id} note={discussionNote} />}
      {isUser ? (
        // 用户消息：使用卡片包装
        <div className={styles.userMessageCard}>
          <div className={styles.userMessage}>
            {content}
          </div>
        </div>
      ) : (
        // AI消息：直接渲染内容，支持Markdown
        <div className={`${styles.assistantMessage} ${discussionNote ? styles.openingMessage : ''}`} role={discussionNote ? 'region' : undefined} aria-label={discussionNote ? 'AI 开场提问' : undefined}>
          {!discussionNote && <div className={styles.assistantIdentity}><BrandIcon size={16} />NoteWithAI</div>}
          {discussionNote && <div className={styles.openingIdentity}><span className={styles.aiMark} aria-hidden="true">AI</span><span>AI 开场提问</span></div>}
          {!content && isLoading ? (
            <div className={styles.loadingDots}>
              <span></span><span></span><span></span>
            </div>
          ) : (
            <>
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  table: ({ children, node: _node, ...props }) => (
                    <div
                      className={styles.markdownTableWrapper}
                      role="region"
                      aria-label="可横向滚动的表格"
                      tabIndex={0}
                    >
                      <table {...props}>{children}</table>
                    </div>
                  ),
                }}
              >
                {content}
              </ReactMarkdown>
              {isLoading && <span className={styles.blinkingCursor}></span>}
            </>
          )}
        </div>
      )}

      {!isUser && snapshots.map((sourceSnapshot, index) => {
        const isBoundNote = !!boundNoteId && sourceSnapshot.noteId === boundNoteId;
        const sourceDetails = (
          <details className={styles.sourceDetails}>
            <summary>
              <ChevronRight size={13} aria-hidden="true" />
              查看{sourceTextLabel}
            </summary>
            <div className={styles.sourceText} role="region" aria-label={sourceTextLabel}>
              {sourceSnapshot.contentText}
            </div>
          </details>
        );
        const imageLimitation = sourceSnapshot.hasImages
          ? <p className={styles.sourceLimitation}>仅使用文字内容，图片尚未识别。</p>
          : null;

        // 笔记就开在旁边：回答依据与笔记内容重复，只保留图片未被识别的必要提示。
        if (isBoundNote && boundNoteVisible) {
          return imageLimitation
            ? <React.Fragment key={`${sourceSnapshot.noteId}-${index}`}>{imageLimitation}</React.Fragment>
            : null;
        }
        // AI 对话页里笔记不在屏上：只保留一行可展开的当轮原文，不再重复标题与版本信息。
        if (isBoundNote) {
          return (
            <div key={`${sourceSnapshot.noteId}-${index}`} className={styles.boundNoteSource}>
              {sourceDetails}
              {imageLimitation}
            </div>
          );
        }

        const sourceDisplay = noteReferenceDisplay(sourceSnapshot);
        return (
        <section key={`${sourceSnapshot.noteId}-${index}`} className={styles.sourceBasis} aria-label="本次回答依据">
          <div className={styles.sourceBasisHeader}>本次回答依据</div>
          <Link href={`/notes?highlight=${encodeURIComponent(sourceSnapshot.noteId)}`} className={styles.sourceNoteLink}>{sourceDisplay.label}</Link>
          {imageLimitation}
          {sourceDetails}
        </section>
      ); })}

      {/* 笔记引用卡片：当从随机漫步卡片发起对话时，展示当前讨论的笔记 */}
      {!isUser && !discussionNote && relatedNotes && relatedNotes.length > 0 && (
        <div className={styles.relatedNotesContainer}>
          <div className={styles.relatedNotesHeader}>
            正在讨论的笔记
          </div>
          <div className={styles.relatedNotesList}>
            {relatedNotes.map((note, i) => {
              const noteId = note.noteId || note.id;
              if (!noteId) return null;
              const display = noteReferenceDisplay(note);
              return (
              <Link
                key={noteId || i}
                href={`/notes?highlight=${encodeURIComponent(noteId)}`}
                className={styles.relatedNoteItem}
              >
                <div className={styles.noteHeader}>
                  <span className={styles.noteTitle}>{display.label}</span>
                </div>
                {display.firstImageSrc && <img src={display.firstImageSrc} alt="笔记首图" width={64} height={64} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6 }} />}
                {(display.dateLabel || display.secondary) && (
                  <div className={styles.noteContent}>
                    {[display.dateLabel, display.secondary].filter(Boolean).join(' · ')}
                  </div>
                )}
              </Link>
            ); })}
          </div>
        </div>
      )}
    </div>
  );
}
