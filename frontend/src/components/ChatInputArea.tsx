/*
Input: 聊天输入、发送状态、回调、情境输入提示和可选的起始页建议
Output: 普通新对话无回声时标题和输入区垂直居中，有回声时为题卡留出滚动空间，单行输入框呈胶囊形
Pos: frontend/src/components
Note: 一旦我被更新，务必更新我的开头注释，以及所属的文件夹的 README
*/
'use client';

import React, { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Loader2 } from 'lucide-react';
import styles from '../app/chat/chat.module.scss';
import { cn } from '@/lib/utils';

interface ChatInputAreaProps {
  input: string;
  loading: boolean;
  error: string;
  onInputChange: (value: string) => void;
  onSend: () => void;
  centered?: boolean; // 当为空状态时，输入框垂直居中显示
  stableOpening?: boolean;
  suggestionComponent?: React.ReactNode; // 输入区之后的可选笔记建议
  suggestionLabel?: string;
  beforeComposer?: React.ReactNode;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  placeholder?: string;
  title?: string;
}

const ChatInputArea: React.FC<ChatInputAreaProps> = ({
  input,
  loading,
  error,
  onInputChange,
  onSend,
  centered = false,
  stableOpening = false,
  suggestionComponent,
  suggestionLabel = '笔记建议',
  beforeComposer,
  inputRef,
  placeholder = '输入您的问题...',
  title = '今天，想从哪里聊起？',
}) => {
  const usesOpeningLayout = centered && stableOpening;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [multiline, setMultiline] = useState(false);
  useImperativeHandle(inputRef, () => textareaRef.current!, []);

  const measureOpeningInput = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const contentHeight = textarea.scrollHeight;
    const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(textarea);
    const singleLineHeight = Math.ceil(parseFloat(lineHeight) + parseFloat(paddingTop) + parseFloat(paddingBottom));
    textarea.style.height = `${contentHeight}px`;
    setMultiline(contentHeight > singleLineHeight);
  }, []);

  useLayoutEffect(() => {
    if (usesOpeningLayout) measureOpeningInput();
  }, [usesOpeningLayout, input, loading, placeholder, measureOpeningInput]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!usesOpeningLayout || !textarea || typeof ResizeObserver === 'undefined') return;
    let width = textarea.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (textarea.offsetWidth === width) return;
      width = textarea.offsetWidth;
      measureOpeningInput();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [usesOpeningLayout, measureOpeningInput]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (loading || !input.trim()) return;
      onSend();
    }
  };

  const handleInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const target = e.target as HTMLTextAreaElement;
    target.style.height = 'auto';
    target.style.height = `${target.scrollHeight}px`;
  };

  // 使用 Tailwind 结合 SCSS 模块的布局
  const containerClassName = cn(
    styles.inputContainer,
    centered && styles.inputContainerCentered,
    usesOpeningLayout && styles.inputContainerStableOpening,
    "flex flex-col items-center transition-all duration-300"
  );

  return (
    <>
      {/* 固定/居中的输入框（空状态时居中） */}
      <div className={containerClassName}>
        <div className={styles.composerGroup}>
          {centered && (
            <h1 className={styles.promptTitle}>{title}</h1>
          )}

          {beforeComposer}
          <div className={cn(styles.composer, usesOpeningLayout && !multiline && styles.composerSingleLine)}>
            <textarea
              ref={textareaRef}
              className={styles.composerTextarea}
              aria-label="聊天消息"
              placeholder={loading ? "AI正在思考中..." : placeholder}
              value={input}
              onChange={(e) => onInputChange(e.target.value)}
              onInput={usesOpeningLayout ? undefined : handleInput}
              onKeyDown={handleKeyDown}
              rows={1}
              disabled={loading}
            />
            <button
              type="button"
              aria-label="发送消息"
              onClick={onSend}
              disabled={loading || !input.trim()}
              className={styles.sendButton}
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </button>
          </div>

          <div className={styles.disclaimer}>
            AI也可能会犯错。请核查重要信息
          </div>
        </div>

        {suggestionComponent && (
          <div className={styles.suggestionSlot} role={centered ? 'region' : undefined}
            aria-label={centered ? suggestionLabel : undefined} tabIndex={centered ? 0 : undefined}>
            {suggestionComponent}
          </div>
        )}
      </div>

      {error && (
        <div role="alert" className={styles.chatError}>
          {error}
        </div>
      )}
    </>
  );
};

export default ChatInputArea;
