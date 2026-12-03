'use client';

import { History, Sparkles, SquarePen } from 'lucide-react';
import { useCallback, useState } from 'react';
import { AccessDeniedState, ErrorState } from '@/components/shared/data-states';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Drawer } from '@/components/ui/drawer';
import { Skeleton } from '@/components/ui/skeleton';
import { PERMISSIONS, useSession } from '@/hooks/use-session';
import { useShellMode } from '@/hooks/use-shell-mode';
import { describeApiError, isForbidden } from '@/lib/api-client';
import { AI_CONVERSATIONS_PAGE_SIZE } from './api';
import { ChatComposer } from './components/chat-composer';
import { ChatThread } from './components/chat-thread';
import { ConversationList } from './components/conversation-list';
import { PrivacyNotice } from './components/privacy-notice';
import {
  useAcknowledgeNotice,
  useAiChat,
  useAiConversations,
  useAiNotice,
  useAiUsage,
  useDeleteConversation,
  useMessageFeedback,
  useOpenConversation,
} from './hooks';
import { AI_FEEDBACK_COMMENT_MAX_CHARS, type AiConversationSummary, type AiFeedbackRating } from './types';

/** General prompts that need no company data (used when HR data tools are off on the server). */
export const SUGGESTED_PROMPTS = [
  'Draft a friendly welcome message for a new team member',
  'What should a clear leave policy cover?',
  'Suggest an agenda for a one-to-one meeting',
  'How do I write constructive feedback for a performance review?',
] as const;

/**
 * Data prompts (AI PRD), shown when the server answers from HR data (notice terms hrData). Each needs a permission so
 * a role is only offered questions it can get an answer to; this is a convenience, the server's tools enforce access.
 */
const DATA_PROMPTS: readonly { text: string; anyOf: readonly string[] }[] = [
  { text: 'How many employees are currently active?', anyOf: [PERMISSIONS.EMPLOYEE_READ_ALL, PERMISSIONS.EMPLOYEE_READ_TEAM] },
  { text: 'Who is absent today?', anyOf: [PERMISSIONS.ATTENDANCE_READ_ALL, PERMISSIONS.ATTENDANCE_READ_TEAM] },
  { text: 'Which employees are on leave this week?', anyOf: [PERMISSIONS.LEAVE_READ_ALL, PERMISSIONS.LEAVE_READ_TEAM] },
  { text: 'Show pending leave approvals', anyOf: [PERMISSIONS.LEAVE_DECIDE_ALL, PERMISSIONS.LEAVE_DECIDE_TEAM] },
  { text: 'Which onboarding tasks are overdue?', anyOf: [PERMISSIONS.ONBOARDING_READ_ALL] },
  { text: 'Summarize this month’s attendance', anyOf: [PERMISSIONS.ATTENDANCE_READ_ALL, PERMISSIONS.ATTENDANCE_READ_TEAM] },
  { text: 'Show department-wise headcount', anyOf: [PERMISSIONS.EMPLOYEE_READ_ALL, PERMISSIONS.EMPLOYEE_READ_TEAM] },
  { text: 'How much leave do I have left?', anyOf: [PERMISSIONS.LEAVE_READ_SELF] },
  { text: 'Summarize my attendance this month', anyOf: [PERMISSIONS.ATTENDANCE_READ_SELF] },
  { text: 'What is left on my onboarding checklist?', anyOf: [PERMISSIONS.ONBOARDING_READ_SELF] },
];

/** The empty-state prompts for this user: up to four data prompts they can use, filled up with general ones. */
export function suggestedPrompts(hrData: boolean, permissions: readonly string[]): string[] {
  if (!hrData) return [...SUGGESTED_PROMPTS];
  const data = DATA_PROMPTS.filter((p) => p.anyOf.some((x) => permissions.includes(x))).map((p) => p.text);
  return [...data, ...SUGGESTED_PROMPTS].slice(0, 4);
}

export function AiAssistantPage() {
  const session = useSession();
  const allowed = session.status !== 'ready' || session.session.permissions.includes(PERMISSIONS.AI_CHAT);
  if (!allowed) return <AccessDeniedState message="You do not have access to the AI assistant." />;
  return <Assistant />;
}

function Assistant() {
  const mode = useShellMode();
  const session = useSession();
  const [page, setPage] = useState(1);
  const list = useAiConversations(page);
  const notice = useAiNotice();
  const usage = useAiUsage('self', 1);
  const chat = useAiChat();
  const opener = useOpenConversation(chat.load);
  const deleter = useDeleteConversation();
  const feedback = useMessageFeedback();
  const ack = useAcknowledgeNotice();

  const [historyOpenState, setHistoryOpen] = useState(false);
  const historyOpen = historyOpenState && mode === 'mobile';
  const [toDelete, setToDelete] = useState<AiConversationSummary | null>(null);
  const [comment, setComment] = useState<{ messageId: string; rating: AiFeedbackRating; text: string } | null>(null);

  const activeId = chat.conversationId ?? opener.openingId;
  const conversations = list.data?.data;
  const total = list.data?.page.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / AI_CONVERSATIONS_PAGE_SIZE));
  const title = conversations?.find((c) => c.id === chat.conversationId)?.title ?? (chat.conversationId ? 'Conversation' : 'New conversation');

  // A 428 from chat means the server wants the (possibly updated) notice accepted again: show it.
  const noticeRequired = chat.error?.kind === 'notice';
  const acknowledged = notice.status === 'success' && notice.data?.acknowledgedAt != null && !noticeRequired;
  const aiOff = usage.data?.enabled === false;
  const quotaReached = usage.data ? usage.data.today.userRequests >= usage.data.today.userLimit : false;
  const canChat = acknowledged && !aiOff && !quotaReached;
  const hrData = notice.data?.terms.hrData === true;
  const prompts = suggestedPrompts(hrData, session.status === 'ready' ? session.session.permissions : []);

  const send = useCallback(
    async (text: string) => {
      const wasNew = chat.conversationId === null;
      const ok = await chat.send(text);
      usage.reload();
      if (ok && wasNew) {
        setPage(1);
        list.reload();
      }
      return ok;
    },
    [chat, usage, list],
  );

  const startNew = () => {
    opener.cancel();
    chat.reset();
    setHistoryOpen(false);
  };
  const openConversation = (id: string) => {
    setHistoryOpen(false);
    if (id === chat.conversationId) return;
    void opener.open(id);
  };
  const confirmDelete = async () => {
    if (!toDelete) return;
    const ok = await deleter.remove(toDelete.id);
    if (!ok) return;
    if (toDelete.id === chat.conversationId || toDelete.id === opener.openingId) startNew();
    setToDelete(null);
    list.reload();
  };
  const rate = async (messageId: string, rating: AiFeedbackRating | null) => {
    if (await feedback.rate(messageId, rating)) chat.setFeedback(messageId, rating);
  };
  const saveComment = async () => {
    if (!comment) return;
    if (await feedback.rate(comment.messageId, comment.rating, comment.text)) {
      chat.setFeedback(comment.messageId, comment.rating);
      setComment(null);
    }
  };

  if (list.status === 'error' && isForbidden(list.error)) return <AccessDeniedState message="You do not have access to the AI assistant." />;

  const history = (
    <ConversationList
      status={list.status}
      conversations={conversations}
      errorMessage={list.error ? describeApiError(list.error) : undefined}
      activeId={activeId}
      openingId={opener.openingId}
      page={page}
      totalPages={totalPages}
      onPage={setPage}
      onOpen={openConversation}
      onDelete={setToDelete}
      onNew={startNew}
      onRetry={list.reload}
    />
  );

  const empty = chat.messages.length === 0 && !opener.openingId;

  return (
    <div className="flex h-[calc(100dvh-3.5rem-2.5rem)] min-h-[440px] gap-4 lg:h-[calc(100dvh-3.5rem-3rem)]">
      <aside aria-label="Conversation history" className="hidden w-[272px] shrink-0 flex-col overflow-hidden rounded-lg border border-line bg-surface lg:flex">
        {history}
      </aside>

      <section aria-labelledby="ai-chat-title" className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-surface">
        <header className="flex min-h-14 items-center gap-2 border-b border-line px-3 py-2 sm:px-4">
          <Button variant="ghost" size="icon" aria-label="Show conversation history" aria-expanded={historyOpen} onClick={() => setHistoryOpen(true)} className="lg:hidden">
            <History strokeWidth={1.75} />
          </Button>
          <div className="min-w-0 flex-1">
            <h2 id="ai-chat-title" className="truncate text-h3 font-semibold text-ink">
              {title}
            </h2>
            <UsageLine usage={usage.data} />
          </div>
          <Button variant="ghost" size="icon" aria-label="New conversation" onClick={startNew} className="lg:hidden">
            <SquarePen strokeWidth={1.75} />
          </Button>
        </header>

        {opener.error ? (
          <div className="px-4 pt-4">
            <ErrorState
              title="Could not open this conversation."
              message={opener.error.view.message}
              onRetry={opener.error.view.kind === 'not_found' ? undefined : () => void opener.open(opener.error!.id)}
            />
          </div>
        ) : null}

        {opener.openingId ? (
          <div className="mx-auto flex w-full max-w-[760px] flex-col gap-5 px-4 py-5 sm:px-6" role="status" aria-label="Loading conversation">
            <Skeleton className="ml-auto h-10 w-2/3" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="ml-auto h-10 w-1/2" />
          </div>
        ) : empty ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-6 text-center">
            <span aria-hidden className="mb-3 flex size-10 items-center justify-center rounded-full bg-primary-soft text-primary">
              <Sparkles className="size-5" strokeWidth={1.75} />
            </span>
            <p className="text-h2 font-semibold text-ink">How can I help?</p>
            <p className="mt-1 max-w-md text-small text-muted">
              {hrData
                ? 'Ask about headcount, attendance, leave and onboarding within your access, or draft messages and think through a people question. Answers show the figures and sources they are based on.'
                : 'Ask about HR practices, draft messages and documents, or think through a people question. The assistant does not have access to your company’s HR records.'}
            </p>
            <div className="mt-5 grid w-full max-w-[640px] gap-2 sm:grid-cols-2">
              {prompts.map((p) => (
                <button
                  key={p}
                  type="button"
                  disabled={!canChat || chat.pending}
                  onClick={() => void send(p)}
                  className="cursor-pointer rounded-lg border border-line bg-surface px-3.5 py-3 text-left text-small text-ink transition-colors duration-[120ms] hover:border-line-strong hover:bg-hover disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ChatThread
            messages={chat.messages}
            pending={chat.pending}
            feedbackPendingId={feedback.pendingId}
            onRate={(id, r) => void rate(id, r)}
            onComment={(id, r) => setComment({ messageId: id, rating: r, text: '' })}
            onRetry={() => void chat.retry().then(() => usage.reload())}
            onAsk={canChat ? (q) => void send(q) : undefined}
          />
        )}

        <div className="flex flex-col gap-3 border-t border-line px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
          {chat.error && !noticeRequired ? (
            <Alert
              variant={chat.error.retryable ? 'warning' : 'danger'}
              className="mx-auto w-full max-w-[760px]"
              onDismiss={chat.clearError}
              action={
                chat.error.retryable && chat.messages.some((m) => m.status === 'failed') ? (
                  <Button size="sm" variant="secondary" onClick={() => void chat.retry().then(() => usage.reload())}>
                    Try again
                  </Button>
                ) : undefined
              }
            >
              {chat.error.message}
            </Alert>
          ) : null}
          {feedback.error ? (
            <Alert variant="danger" className="mx-auto w-full max-w-[760px]" onDismiss={feedback.clearError}>
              Your feedback was not saved. {feedback.error.message}
            </Alert>
          ) : null}
          {aiOff ? (
            <Alert variant="info" className="mx-auto w-full max-w-[760px]">
              The AI assistant is turned off right now. You can still read and delete your conversations.
            </Alert>
          ) : null}

          {notice.status === 'loading' ? (
            <Skeleton className="mx-auto h-12 w-full max-w-[760px]" />
          ) : notice.status === 'error' ? (
            <div className="mx-auto w-full max-w-[760px]">
              <ErrorState title="Could not load the AI notice." message={describeApiError(notice.error)} onRetry={notice.reload} />
            </div>
          ) : !acknowledged ? (
            <div className="mx-auto max-h-[60dvh] w-full max-w-[760px] overflow-y-auto">
              {notice.data ? (
                <PrivacyNotice
                  terms={notice.data.terms}
                  pending={ack.pending}
                  error={ack.error}
                  onAccept={async () => {
                    // Acknowledge exactly the version on screen. Either way, reload: on success to unlock the
                    // composer, on 409 (the notice changed meanwhile) to show the current text.
                    await ack.acknowledge(notice.data!.version);
                    chat.clearError();
                    notice.reload();
                  }}
                />
              ) : null}
            </div>
          ) : (
            <ChatComposer
              onSend={send}
              pending={chat.pending}
              disabled={!canChat}
              disabledReason={aiOff ? 'The AI assistant is turned off' : quotaReached ? 'You have reached today’s limit' : undefined}
              autoFocus={mode === 'desktop'}
            />
          )}
        </div>
      </section>

      <Drawer open={historyOpen} onClose={() => setHistoryOpen(false)} title="Conversations">
        <div className="-mx-4 -my-5 flex h-[calc(100%+2.5rem)] flex-col sm:-mx-6">{history}</div>
      </Drawer>

      <Dialog
        open={toDelete !== null}
        onClose={() => !deleter.pending && setToDelete(null)}
        title="Delete this conversation?"
        description="The conversation and all of its messages will be permanently deleted. This cannot be undone."
        footer={
          <>
            <Button variant="secondary" onClick={() => setToDelete(null)} disabled={deleter.pending}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void confirmDelete()} loading={deleter.pending} loadingText="Deleting…">
              Delete
            </Button>
          </>
        }
      >
        <p className="truncate text-body font-medium text-ink">{toDelete?.title}</p>
        {deleter.error ? (
          <Alert variant="danger" className="mt-3">
            {deleter.error.message}
          </Alert>
        ) : null}
      </Dialog>

      <Dialog
        open={comment !== null}
        onClose={() => setComment(null)}
        title="Add a comment"
        description="Tell us what was good or what went wrong. Comments are stored in GSC Peoples and are not sent to the AI provider."
        footer={
          <>
            <Button variant="secondary" onClick={() => setComment(null)}>
              Cancel
            </Button>
            <Button onClick={() => void saveComment()} loading={feedback.pendingId === comment?.messageId} loadingText="Saving…">
              Save
            </Button>
          </>
        }
      >
        <label htmlFor="ai-feedback-comment" className="sr-only">
          Comment
        </label>
        <textarea
          id="ai-feedback-comment"
          rows={4}
          maxLength={AI_FEEDBACK_COMMENT_MAX_CHARS}
          value={comment?.text ?? ''}
          onChange={(e) => setComment((c) => (c ? { ...c, text: e.target.value } : c))}
          className="w-full resize-y rounded-md border border-line-strong bg-surface px-3 py-2 text-body text-ink outline-none focus:border-primary"
          placeholder="Optional. Please do not include personal information."
        />
        <p className="mt-1 text-right text-caption text-muted tabular-nums">
          {(comment?.text.length ?? 0).toLocaleString()} / {AI_FEEDBACK_COMMENT_MAX_CHARS.toLocaleString()}
        </p>
      </Dialog>
    </div>
  );
}

function UsageLine({ usage }: { usage: ReturnType<typeof useAiUsage>['data'] }) {
  if (!usage) return null;
  const { userRequests, userLimit } = usage.today;
  const left = Math.max(0, userLimit - userRequests);
  return (
    <p className="truncate text-caption text-muted">
      {left === 0 ? 'Daily limit reached. It resets at 00:00 UTC.' : `${left} of ${userLimit} messages left today`}
    </p>
  );
}
