'use client';

import { useCallback, useRef, useState } from 'react';
import { useAsyncData } from '@/modules/employees/hooks/use-async-data';
import {
  acknowledgeAiNotice,
  clearMessageFeedback,
  deleteConversation,
  getAiNotice,
  getAiUsage,
  getConversation,
  listConversations,
  sendChatMessage,
  setMessageFeedback,
} from './api';
import { describeAiError, type AiErrorView } from './errors';
import type { AiFeedbackRating, ChatMessage } from './types';

/**
 * Data hooks for the AI assistant. Reads use the shared `useAsyncData` loader (out-of-order responses are ignored);
 * the chat hook keeps an optimistic copy of the user's message so the UI can show it immediately and offer a retry
 * when the request fails. Nothing here stores conversation content outside React state.
 */

export function useAiConversations(page = 1, enabled = true) {
  return useAsyncData(`ai-conversations:${page}`, () => listConversations(page), enabled);
}

export function useAiConversation(id: string | null) {
  return useAsyncData(`ai-conversation:${id ?? ''}`, () => getConversation(id!), id !== null);
}

export function useAiUsage(scope: 'self' | 'company' = 'self', days = 30, enabled = true) {
  return useAsyncData(`ai-usage:${scope}:${days}`, () => getAiUsage(scope, days), enabled);
}

export function useAiNotice(enabled = true) {
  return useAsyncData('ai-notice', getAiNotice, enabled);
}

/** Accepts the AI privacy notice; `pending` and a ready-to-show `error`. */
export function useAcknowledgeNotice() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AiErrorView | null>(null);
  const acknowledge = useCallback(async (version: string) => {
    setPending(true);
    setError(null);
    try {
      await acknowledgeAiNotice(version);
      return true;
    } catch (e) {
      setError(describeAiError(e));
      return false;
    } finally {
      setPending(false);
    }
  }, []);
  return { acknowledge, pending, error };
}

/**
 * Rates answers. `rate(id, rating)` sets or replaces the rating, `rate(id, null)` removes it. One request per message
 * at a time; `pendingId` marks the message being saved.
 */
export function useMessageFeedback() {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<AiErrorView | null>(null);
  const inFlight = useRef(new Set<string>());
  const rate = useCallback(async (messageId: string, rating: AiFeedbackRating | null, comment?: string) => {
    if (inFlight.current.has(messageId)) return false;
    inFlight.current.add(messageId);
    setPendingId(messageId);
    setError(null);
    try {
      if (rating === null) await clearMessageFeedback(messageId);
      else await setMessageFeedback(messageId, comment === undefined ? { rating } : { rating, comment });
      return true;
    } catch (e) {
      setError(describeAiError(e));
      return false;
    } finally {
      inFlight.current.delete(messageId);
      setPendingId((id) => (id === messageId ? null : id));
    }
  }, []);
  return { rate, pendingId, error, clearError: () => setError(null) };
}

export interface AiChatState {
  conversationId: string | null;
  messages: ChatMessage[];
  pending: boolean;
  error: AiErrorView | null;
  send: (text: string) => Promise<boolean>;
  /** Re-sends the last failed message. */
  retry: () => Promise<boolean>;
  /** Starts an empty conversation (nothing is deleted). */
  reset: () => void;
  /** Loads an existing conversation's messages (from `useAiConversation` / GET /ai/conversations/:id). */
  load: (conversationId: string, messages: readonly Omit<ChatMessage, 'status'>[]) => void;
  /** Updates the local copy of an answer's rating after the server accepted it. */
  setFeedback: (messageId: string, rating: AiFeedbackRating | null) => void;
  /** Clears the current error (e.g. after the user dismissed it). */
  clearError: () => void;
}

let localId = 0;
const nextLocalId = () => `local-${++localId}`;

export function useAiChat(): AiChatState {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AiErrorView | null>(null);
  const busy = useRef(false);
  const conversationRef = useRef<string | null>(null);

  const submit = useCallback(async (text: string, localMessageId: string): Promise<boolean> => {
    if (busy.current) return false; // one request at a time: a double click never sends twice
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      const startedIn = conversationRef.current;
      const res = await sendChatMessage(startedIn ? { conversationId: startedIn, message: text } : { message: text });
      if (conversationRef.current !== startedIn) return false; // the user switched conversations meanwhile
      conversationRef.current = res.conversationId;
      setConversationId(res.conversationId);
      setMessages((list) => [
        ...list.filter((m) => m.id !== localMessageId),
        { ...res.userMessage, status: 'sent' },
        { ...res.message, status: 'sent', followUps: res.suggestedQuestions ?? [] },
      ]);
      return true;
    } catch (e) {
      setMessages((list) => list.map((m) => (m.id === localMessageId ? { ...m, status: 'failed' } : m)));
      setError(describeAiError(e));
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }, []);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy.current) return false;
      const local: ChatMessage = { id: nextLocalId(), role: 'USER', content: text, createdAt: new Date().toISOString(), status: 'pending' };
      setMessages((list) => [...list.filter((m) => m.status !== 'failed'), local]);
      return submit(text, local.id);
    },
    [submit],
  );

  const retry = useCallback(async () => {
    const failed = [...messages].reverse().find((m) => m.status === 'failed');
    if (!failed || busy.current) return false;
    setMessages((list) => list.map((m) => (m.id === failed.id ? { ...m, status: 'pending' } : m)));
    return submit(failed.content, failed.id);
  }, [messages, submit]);

  const reset = useCallback(() => {
    conversationRef.current = null;
    setConversationId(null);
    setMessages([]);
    setError(null);
  }, []);

  const load = useCallback((id: string, list: readonly Omit<ChatMessage, 'status'>[]) => {
    conversationRef.current = id;
    setConversationId(id);
    setMessages(list.map((m) => ({ ...m, status: 'sent' })));
    setError(null);
  }, []);

  const setFeedback = useCallback((messageId: string, rating: AiFeedbackRating | null) => {
    setMessages((list) => list.map((m) => (m.id === messageId ? { ...m, feedback: rating } : m)));
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { conversationId, messages, pending, error, send, retry, reset, load, setFeedback, clearError };
}

/**
 * Opens a stored conversation: fetches it and hands it to the chat. If the user opens another one before the first
 * arrives, the older response is ignored.
 */
export function useOpenConversation(load: AiChatState['load']) {
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; view: AiErrorView } | null>(null);
  const latest = useRef<string | null>(null);
  const open = useCallback(
    async (id: string) => {
      latest.current = id;
      setOpeningId(id);
      setError(null);
      try {
        const detail = await getConversation(id);
        if (latest.current !== id) return false;
        load(detail.id, detail.messages);
        return true;
      } catch (e) {
        if (latest.current === id) setError({ id, view: describeAiError(e) });
        return false;
      } finally {
        if (latest.current === id) setOpeningId(null);
      }
    },
    [load],
  );
  const cancel = useCallback(() => {
    latest.current = null;
    setOpeningId(null);
    setError(null);
  }, []);
  return { open, cancel, openingId, error };
}

/** Deletes a conversation; `pending` and a ready-to-show `error` for the confirm dialog. */
export function useDeleteConversation() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AiErrorView | null>(null);
  const remove = useCallback(async (id: string) => {
    setPending(true);
    setError(null);
    try {
      await deleteConversation(id);
      return true;
    } catch (e) {
      setError(describeAiError(e));
      return false;
    } finally {
      setPending(false);
    }
  }, []);
  return { remove, pending, error };
}
