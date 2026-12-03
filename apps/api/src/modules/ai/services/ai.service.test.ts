import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../prompts/system.prompt';
import type { MessageRow } from '../repositories/ai.repositories';
import { conversationTitle, HISTORY_CHAR_BUDGET, HISTORY_MESSAGE_LIMIT, selectHistory } from './ai.service';
import { utcDayStart } from './ai-usage.service';

const row = (i: number, content = `m${i}`): MessageRow => ({
  id: `id-${i}`,
  conversationId: 'c',
  role: i % 2 === 0 ? 'USER' : 'ASSISTANT',
  content,
  model: null,
  createdAt: new Date(1_700_000_000_000 + i * 1000),
});

describe('selectHistory (token control)', () => {
  it('keeps the latest turns, oldest first, mapped to provider roles', () => {
    expect(selectHistory([row(0), row(1)])).toEqual([
      { role: 'user', content: 'm0' },
      { role: 'assistant', content: 'm1' },
    ]);
  });

  it(`never sends more than ${HISTORY_MESSAGE_LIMIT} messages`, () => {
    const out = selectHistory(Array.from({ length: 50 }, (_, i) => row(i)));
    expect(out).toHaveLength(HISTORY_MESSAGE_LIMIT);
    expect(out.at(-1)!.content).toBe('m49');
  });

  it('drops the oldest turns once the character budget is reached', () => {
    const big = 'x'.repeat(HISTORY_CHAR_BUDGET / 2 - 10);
    const out = selectHistory([row(0, big), row(1, big), row(2, big)]);
    expect(out).toHaveLength(2);
    expect(out.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(HISTORY_CHAR_BUDGET);
  });
});

describe('conversationTitle', () => {
  it('collapses whitespace and truncates long questions', () => {
    expect(conversationTitle('  How   many\nleave days?  ')).toBe('How many leave days?');
    const t = conversationTitle('word '.repeat(40));
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith('…')).toBe(true);
  });
});

describe('buildSystemPrompt', () => {
  it('names the role, refuses to invent company data and carries no personal data', () => {
    const p = buildSystemPrompt({ roleKey: 'HR_ADMIN', today: new Date('2026-12-01T10:00:00Z') });
    expect(p).toContain('HR Admin');
    expect(p).toContain('2026-12-01');
    expect(p).toMatch(/Never invent/);
    expect(p).toMatch(/never approve or reject leave/);
  });
  it('falls back to the least-privileged label for unknown roles', () => {
    expect(buildSystemPrompt({ roleKey: 'ROOT', today: new Date() })).toContain('role: Employee');
  });
});

describe('utcDayStart', () => {
  it('truncates to 00:00 UTC', () => {
    expect(utcDayStart(new Date('2026-12-01T23:59:59.999Z')).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });
});
