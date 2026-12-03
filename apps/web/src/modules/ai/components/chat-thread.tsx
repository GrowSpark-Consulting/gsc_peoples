'use client';

import { Check, Copy, MessageSquareText, RotateCw, Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { AiFeedbackRating, ChatMessage } from '../types';
import { AnswerData } from './answer-data';
import { MarkdownLite } from './markdown-lite';

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export interface ChatThreadProps {
  messages: ChatMessage[];
  pending: boolean;
  feedbackPendingId: string | null;
  onRate: (messageId: string, rating: AiFeedbackRating | null) => void;
  onComment: (messageId: string, rating: AiFeedbackRating) => void;
  onRetry: () => void;
  /** Asks a suggested follow-up question. Without it, follow-ups are not shown. */
  onAsk?: (question: string) => void;
}

/**
 * The messages of one conversation. A polite live region announces new answers; the view follows the newest message
 * unless the user has scrolled up to read.
 */
export function ChatThread({ messages, pending, feedbackPendingId, onRate, onComment, onRetry, onAsk }: ChatThreadProps) {
  const lastId = messages.at(-1)?.id;
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div role="log" aria-label="Conversation" aria-busy={pending || undefined} className="mx-auto flex w-full max-w-[760px] flex-col gap-5 px-4 py-5 sm:px-6">
        {messages.map((m) =>
          m.role === 'USER' ? (
            <UserBubble key={m.id} message={m} onRetry={onRetry} />
          ) : (
            <Answer
              key={m.id}
              message={m}
              saving={feedbackPendingId === m.id}
              onRate={onRate}
              onComment={onComment}
              onAsk={m.id === lastId && !pending ? onAsk : undefined}
            />
          ),
        )}
        {pending ? (
          <div className="flex items-center gap-3" role="status">
            <AssistantMark />
            <span className="flex items-center gap-1" aria-hidden>
              {[0, 1, 2].map((i) => (
                <span
                  key={i}
                  className="size-1.5 animate-pulse rounded-full bg-muted motion-reduce:animate-none"
                  style={{ animationDelay: `${i * 160}ms` }}
                />
              ))}
            </span>
            <span className="sr-only">The assistant is writing an answer</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AssistantMark() {
  return (
    <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary">
      <Sparkles className="size-3.5" strokeWidth={2} />
    </span>
  );
}

function UserBubble({ message, onRetry }: { message: ChatMessage; onRetry: () => void }) {
  const failed = message.status === 'failed';
  return (
    <div className="flex flex-col items-end gap-1">
      <span className="sr-only">You said:</span>
      <div
        className={cn(
          'max-w-[85%] rounded-lg rounded-br-sm px-3.5 py-2.5 text-body break-words whitespace-pre-wrap [overflow-wrap:anywhere] sm:max-w-[75%]',
          failed ? 'bg-danger-soft text-ink' : 'bg-primary text-on-primary',
          message.status === 'pending' && 'opacity-80',
        )}
      >
        {message.content}
      </div>
      {failed ? (
        <div className="flex items-center gap-2 text-caption text-danger">
          <span>Not sent</span>
          <Button variant="ghost" size="sm" icon={<RotateCw />} onClick={onRetry} className="text-ink">
            Retry
          </Button>
        </div>
      ) : message.status === 'sent' ? (
        <time dateTime={message.createdAt} className="text-caption text-muted">
          {timeFmt.format(new Date(message.createdAt))}
        </time>
      ) : null}
    </div>
  );
}

function Answer({
  message,
  saving,
  onRate,
  onComment,
  onAsk,
}: {
  message: ChatMessage;
  saving: boolean;
  onRate: ChatThreadProps['onRate'];
  onComment: ChatThreadProps['onComment'];
  onAsk?: (question: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const rating = message.feedback ?? null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable (permissions/insecure context): nothing to do */
    }
  };
  const rateButton = (value: AiFeedbackRating, label: string, Icon: typeof ThumbsUp) => (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      aria-pressed={rating === value}
      disabled={saving}
      onClick={() => onRate(message.id, rating === value ? null : value)}
      className={cn('size-8 text-muted hover:text-ink pointer-coarse:size-10', rating === value && 'bg-primary-soft text-primary hover:text-primary')}
    >
      <Icon strokeWidth={1.75} />
    </Button>
  );
  return (
    <div className="flex gap-3">
      <AssistantMark />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="sr-only">Assistant:</span>
        <MarkdownLite text={message.content} className="text-body text-ink" />
        <AnswerData sources={message.sources} cards={message.cards} />
        <div className="-ml-2 flex flex-wrap items-center gap-0.5" role="group" aria-label="Answer actions">
          {rateButton('HELPFUL', 'Helpful', ThumbsUp)}
          {rateButton('NOT_HELPFUL', 'Not helpful', ThumbsDown)}
          {rating ? (
            <Button variant="ghost" size="sm" icon={<MessageSquareText />} onClick={() => onComment(message.id, rating)} disabled={saving} className="text-muted hover:text-ink">
              Add comment
            </Button>
          ) : null}
          <Button variant="ghost" size="icon" aria-label={copied ? 'Copied' : 'Copy answer'} onClick={copy} className="size-8 text-muted hover:text-ink pointer-coarse:size-10">
            {copied ? <Check strokeWidth={1.75} /> : <Copy strokeWidth={1.75} />}
          </Button>
          <time dateTime={message.createdAt} className="ml-1 text-caption text-muted">
            {timeFmt.format(new Date(message.createdAt))}
          </time>
        </div>
        {onAsk && message.followUps?.length ? (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested follow-up questions">
            {message.followUps.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => onAsk(q)}
                className="cursor-pointer rounded-full border border-line bg-surface px-3 py-1.5 text-left text-small text-ink transition-colors duration-[120ms] hover:border-line-strong hover:bg-hover pointer-coarse:py-2.5"
              >
                {q}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
