'use client';

import { ChevronLeft, ChevronRight, MessageSquare, SquarePen, Trash2 } from 'lucide-react';
import { ErrorState } from '@/components/shared/data-states';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { AiConversationSummary } from '../types';

const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** "14:05" today, "3 Dec" otherwise. */
export function shortWhen(iso: string, now = new Date()) {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString() ? timeFmt.format(d) : dayFmt.format(d);
}

export interface ConversationListProps {
  status: 'idle' | 'loading' | 'success' | 'error';
  conversations: AiConversationSummary[] | undefined;
  errorMessage?: string;
  activeId: string | null;
  openingId: string | null;
  page: number;
  totalPages: number;
  onPage: (page: number) => void;
  onOpen: (id: string) => void;
  onDelete: (conversation: AiConversationSummary) => void;
  onNew: () => void;
  onRetry: () => void;
}

/** Conversation history: own conversations only (the API never returns anyone else's), newest first. */
export function ConversationList({
  status,
  conversations,
  errorMessage,
  activeId,
  openingId,
  page,
  totalPages,
  onPage,
  onOpen,
  onDelete,
  onNew,
  onRetry,
}: ConversationListProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-3">
        <Button variant="secondary" className="w-full" icon={<SquarePen />} onClick={onNew}>
          New conversation
        </Button>
      </div>
      <h2 className="px-4 pb-1 text-caption font-medium tracking-wide text-muted uppercase">History</h2>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
        {status === 'loading' && !conversations ? (
          <div className="flex flex-col gap-2 p-2" aria-label="Loading conversations" role="status">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : status === 'error' && !conversations ? (
          <div className="p-2">
            <ErrorState title="Could not load your conversations." message={errorMessage ?? 'Please try again.'} onRetry={onRetry} />
          </div>
        ) : !conversations?.length ? (
          <div className="flex flex-col items-center gap-1 px-4 py-8 text-center">
            <MessageSquare className="size-5 text-muted" strokeWidth={1.75} aria-hidden />
            <p className="text-small text-muted">No conversations yet. Your chats will appear here.</p>
          </div>
        ) : (
          <ul className="flex flex-col gap-0.5" aria-label="Your conversations">
            {conversations.map((c) => {
              const active = c.id === activeId;
              return (
                <li key={c.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => onOpen(c.id)}
                    aria-current={active ? 'true' : undefined}
                    aria-busy={openingId === c.id || undefined}
                    className={cn(
                      'flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md py-2 pr-10 pl-3 text-left transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:outline-focus-ring',
                      active ? 'bg-primary-soft text-ink' : 'text-ink hover:bg-hover',
                    )}
                  >
                    <span className={cn('w-full truncate text-body', active && 'font-medium')}>{c.title}</span>
                    <span className="text-caption text-muted">{shortWhen(c.updatedAt)}</span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete conversation: ${c.title}`}
                    onClick={() => onDelete(c)}
                    // Centred with inset + auto margins, NOT -translate-y-1/2: Button's active:translate-y-px sets the same
                    // translate, so a translate-centred button jumped ~17px on mousedown and the click missed it.
                    className="absolute inset-y-0 right-1 my-auto size-8 text-muted opacity-100 hover:text-danger focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100 pointer-coarse:size-10 pointer-coarse:opacity-100"
                  >
                    <Trash2 strokeWidth={1.75} />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {totalPages > 1 ? (
        <nav aria-label="Conversation pages" className="flex items-center justify-between border-t border-line px-3 py-2">
          <Button variant="ghost" size="sm" icon={<ChevronLeft />} disabled={page <= 1} onClick={() => onPage(page - 1)}>
            Newer
          </Button>
          <span className="text-caption text-muted">
            {page} / {totalPages}
          </span>
          <Button variant="ghost" size="sm" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>
            Older
            <ChevronRight />
          </Button>
        </nav>
      ) : null}
    </div>
  );
}
