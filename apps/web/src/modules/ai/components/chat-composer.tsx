'use client';

import { ArrowUp } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { AI_MESSAGE_MAX_CHARS } from '../types';

const COUNTER_FROM = AI_MESSAGE_MAX_CHARS - 500;

/**
 * Message box. Enter sends, Shift+Enter adds a line (IME composition is respected). Grows with its content up to a
 * limit, then scrolls. The text is cleared only when the send was accepted, so nothing typed is lost on failure.
 */
export function ChatComposer({
  onSend,
  pending,
  disabled,
  disabledReason,
  autoFocus,
}: {
  onSend: (text: string) => Promise<boolean>;
  pending: boolean;
  disabled?: boolean;
  disabledReason?: string;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const counterId = useId();
  const length = text.trim().length;
  const tooLong = text.trim().length > AI_MESSAGE_MAX_CHARS;
  const canSend = !disabled && !pending && length > 0 && !tooLong;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const submit = async () => {
    if (!canSend) return;
    const value = text;
    setText('');
    const ok = await onSend(value);
    if (!ok) setText((current) => current || value); // restore unless the user already typed something new
    ref.current?.focus();
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="mx-auto w-full max-w-[760px]"
    >
      <div
        className={cn(
          'flex items-end gap-2 rounded-lg border bg-surface p-2 transition-colors duration-[120ms] focus-within:border-primary',
          tooLong ? 'border-danger' : 'border-line-strong',
          disabled && 'bg-sunken',
        )}
      >
        <label htmlFor={`${hintId}-input`} className="sr-only">
          Message the AI assistant
        </label>
        <textarea
          id={`${hintId}-input`}
          ref={ref}
          rows={1}
          value={text}
          autoFocus={autoFocus}
          disabled={disabled}
          maxLength={AI_MESSAGE_MAX_CHARS + 200}
          placeholder={disabled ? (disabledReason ?? 'The assistant is unavailable') : 'Ask a question…'}
          aria-describedby={`${hintId} ${length >= COUNTER_FROM ? counterId : ''}`.trim()}
          aria-invalid={tooLong || undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          className="max-h-[200px] min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-body text-ink outline-none placeholder:text-muted disabled:cursor-not-allowed"
        />
        <Button type="submit" size="icon" aria-label="Send message" disabled={!canSend} loading={pending} className="shrink-0">
          {pending ? null : <ArrowUp strokeWidth={2} />}
        </Button>
      </div>
      <div className="mt-1.5 flex items-start justify-between gap-3 px-1">
        <p id={hintId} className="text-caption text-muted">
          AI answers can be wrong. Do not share passwords or sensitive personal data.
          <span className="hidden sm:inline"> Enter to send, Shift+Enter for a new line.</span>
        </p>
        {length >= COUNTER_FROM ? (
          <span id={counterId} className={cn('shrink-0 text-caption tabular-nums', tooLong ? 'text-danger' : 'text-muted')} aria-live="polite">
            {length.toLocaleString()} / {AI_MESSAGE_MAX_CHARS.toLocaleString()}
          </span>
        ) : null}
      </div>
    </form>
  );
}
