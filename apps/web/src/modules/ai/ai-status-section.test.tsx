// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiError, mockApi } from '@/test/api-mock';
import { AiStatusSection } from './components/ai-status-section';

const status = (over: object = {}) => ({
  body: {
    data: {
      state: 'ready',
      provider: 'Groq',
      model: 'llama-test',
      limits: { dailyUserLimit: 30, dailyCompanyLimit: 200, ratePerMinute: 10, maxOutputTokens: 1500, timeoutMs: 20000 },
      retentionDays: null,
      noticeVersion: '2026-12-03+groq.rnone',
      hrDataTools: false,
      inFlight: 2,
      last24h: { since: '2026-12-02T10:00:00.000Z', requests: 12, succeeded: 9, timeouts: 1, providerBusy: 1, badResponses: 0, providerErrors: 1, cancelled: 0, averageLatencyMs: 1840 },
      ...over,
    },
  },
});

afterEach(() => vi.unstubAllGlobals());

describe('AI assistant status (Settings, Super Admin)', () => {
  it('shows state, configuration and this company’s last 24 hours', async () => {
    mockApi({ 'GET /ai/status': status() });
    render(<AiStatusSection />);
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('Groq · llama-test')).toBeInTheDocument();
    expect(screen.getByText('Answers from HR data').nextSibling).toHaveTextContent('Off');
    expect(screen.getByText('30 per user · 200 per company')).toBeInTheDocument();
    expect(screen.getByText('Until the user deletes them')).toBeInTheDocument();
    expect(screen.getByText('Failed').nextSibling).toHaveTextContent('3 (timeouts 1, service busy 1, bad answers 0, errors 1)');
    expect(screen.getByText('Average response time').nextSibling).toHaveTextContent('1.8 s');
    expect(screen.getByText('Being answered now').nextSibling).toHaveTextContent('2');
  });

  it('explains a degraded or switched-off assistant and HR data being on', async () => {
    mockApi({ 'GET /ai/status': status({ state: 'degraded', hrDataTools: true, retentionDays: 90 }) });
    render(<AiStatusSection />);
    expect(await screen.findByText('Degraded')).toBeInTheDocument();
    expect(screen.getByText(/Recent requests to the AI service failed/)).toBeInTheDocument();
    expect(screen.getByText(/On \(summaries within each user’s access\)/)).toBeInTheDocument();
    expect(screen.getByText('90 days after the last message')).toBeInTheDocument();
  });

  it('reports a load failure with a retry', async () => {
    mockApi({ 'GET /ai/status': apiError(403, 'FORBIDDEN', 'You do not have permission') });
    render(<AiStatusSection />);
    expect(await screen.findByText('Could not load the AI assistant status.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
