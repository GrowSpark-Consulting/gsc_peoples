'use client';

import { ErrorState } from '@/components/shared/data-states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { describeApiError } from '@/lib/api-client';
import { useAsyncData } from '@/modules/employees/hooks/use-async-data';
import { Section } from '@/modules/shared/page-state';
import { getAiStatus } from '../api';
import type { AiStatus } from '../types';

/**
 * AI assistant status for Super Admins (GET /ai/status, `ai-usage:read:all`). Read-only: the switches are server
 * environment variables, changed by operations, not here. Figures are this company's only.
 */

const STATE: Record<AiStatus['state'], { label: string; variant: 'success' | 'warning' | 'danger' | 'neutral'; help: string }> = {
  ready: { label: 'Ready', variant: 'success', help: 'The assistant is answering.' },
  degraded: { label: 'Degraded', variant: 'warning', help: 'Recent requests to the AI service failed. Users may see errors; it recovers on the next successful answer.' },
  not_configured: { label: 'Not configured', variant: 'danger', help: 'AI is switched on but the AI service is not configured on the server.' },
  disabled: { label: 'Off', variant: 'neutral', help: 'AI is switched off on the server. History, deletion and feedback still work.' },
};

const num = new Intl.NumberFormat();

export function AiStatusSection() {
  const q = useAsyncData('ai:status', getAiStatus);
  return (
    <Section
      title="AI assistant"
      action={
        <Button variant="ghost" size="sm" onClick={q.reload} disabled={q.status === 'loading'}>
          Refresh
        </Button>
      }
    >
      {q.status === 'error' ? (
        <ErrorState title="Could not load the AI assistant status." message={describeApiError(q.error)} onRetry={q.reload} />
      ) : !q.data ? (
        <div className="flex flex-col gap-3" aria-busy>
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : (
        <StatusBody s={q.data} />
      )}
    </Section>
  );
}

function StatusBody({ s }: { s: AiStatus }) {
  const state = STATE[s.state];
  const l = s.last24h;
  const failed = l.timeouts + l.providerBusy + l.badResponses + l.providerErrors;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Badge variant={state.variant}>{state.label}</Badge>
        <p className="text-small text-muted">{state.help}</p>
      </div>

      <Facts
        label="Configuration"
        items={[
          ['AI service', `${s.provider} · ${s.model}`],
          ['Answers from HR data', s.hrDataTools ? 'On (summaries within each user’s access)' : 'Off'],
          ['Daily allowance', `${num.format(s.limits.dailyUserLimit)} per user · ${num.format(s.limits.dailyCompanyLimit)} per company`],
          ['Burst limit', `${num.format(s.limits.ratePerMinute)} per user per minute`],
          ['Conversation retention', s.retentionDays === null ? 'Until the user deletes them' : `${num.format(s.retentionDays)} days after the last message`],
          ['Privacy notice version', s.noticeVersion],
        ]}
      />

      <Facts
        label="This company, last 24 hours"
        items={[
          ['Requests', num.format(l.requests)],
          ['Answered', num.format(l.succeeded)],
          ['Failed', failed ? `${num.format(failed)} (timeouts ${l.timeouts}, service busy ${l.providerBusy}, bad answers ${l.badResponses}, errors ${l.providerErrors})` : '0'],
          ['Cancelled by the user', num.format(l.cancelled)],
          ['Average response time', l.averageLatencyMs === null ? '—' : `${(l.averageLatencyMs / 1000).toFixed(1)} s`],
          ['Being answered now', num.format(s.inFlight)],
        ]}
      />
    </div>
  );
}

function Facts({ label, items }: { label: string; items: [string, string][] }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-label font-medium text-muted">{label}</h3>
      <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map(([k, v]) => (
          <div key={k} className="flex min-w-0 flex-col">
            <dt className="text-caption text-muted">{k}</dt>
            <dd className="text-body break-words text-ink [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
