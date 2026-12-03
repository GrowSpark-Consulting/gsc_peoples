'use client';

import { Database } from 'lucide-react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { AiCard, AiSource } from '../types';

/**
 * What an HR-data answer was built from, rendered under the answer: the server-computed result cards (metrics and
 * tables) and the sources (what was queried, for which period and scope, and when). Cards come from the server's
 * authorised queries, never from the model, so the numbers and names here are the system of record's, even if the
 * model's wording is off. Everything renders as text; nothing is HTML or a link.
 */

const SCOPE_LABEL: Record<NonNullable<AiSource['scope']>, string> = { company: 'Whole company', team: 'Your team', self: 'You only' };
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' });
const numFmt = new Intl.NumberFormat();

const show = (v: string | number | null | undefined) => (v === null || v === undefined || v === '' ? '—' : typeof v === 'number' ? numFmt.format(v) : v);

export function AnswerData({ sources, cards }: { sources?: AiSource[]; cards?: AiCard[] }) {
  if (!sources?.length && !cards?.length) return null;
  return (
    <div className="mt-1 flex flex-col gap-3">
      {cards?.map((card, i) => (card.kind === 'metrics' ? <MetricsCard key={i} card={card} /> : <TableCard key={i} card={card} />))}
      {sources?.length ? <Sources sources={sources} /> : null}
    </div>
  );
}

function MetricsCard({ card }: { card: Extract<AiCard, { kind: 'metrics' }> }) {
  return (
    <section aria-label={card.title} className="rounded-lg border border-line bg-surface p-3 sm:p-4">
      <h3 className="mb-2 text-label font-medium text-muted">{card.title}</h3>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        {card.items.map((item) => (
          <div key={item.label} className="flex min-w-0 flex-col">
            <dt className="truncate text-caption text-muted" title={item.label}>
              {item.label}
            </dt>
            <dd className="gs-num text-h3 font-semibold text-ink">
              {show(item.value)}
              {item.unit ? <span className="ml-0.5 text-small font-normal text-muted">{item.unit}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function TableCard({ card }: { card: Extract<AiCard, { kind: 'table' }> }) {
  const numeric = (key: string) => card.rows.length > 0 && card.rows.every((r) => r[key] === null || typeof r[key] === 'number');
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-label font-medium text-muted">{card.title}</h3>
      <Table label={`${card.title} (scrollable)`} aria-label={card.title}>
        <TableHeader>
          <TableRow>
            {card.columns.map((c) => (
              <TableHead key={c.key} align={numeric(c.key) ? 'right' : 'left'}>
                {c.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {card.rows.map((row, i) => (
            <TableRow key={i}>
              {card.columns.map((c) => (
                <TableCell key={c.key} numeric={numeric(c.key)} className="h-10">
                  {show(row[c.key])}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {card.truncated ? (
        <p className="text-caption text-muted">
          Showing {numFmt.format(card.rows.length)} of {numFmt.format(card.total)}. Open the related page for the full list.
        </p>
      ) : null}
    </div>
  );
}

function Sources({ sources }: { sources: AiSource[] }) {
  return (
    <div className="flex items-start gap-2 text-caption text-muted">
      <Database className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
      <ul aria-label="Sources" className="flex min-w-0 flex-col gap-0.5">
        {sources.map((s, i) => (
          <li key={`${s.kind}-${i}`} className="break-words [overflow-wrap:anywhere]">
            <span className="text-ink">{s.label}</span>
            {s.period ? <> · {s.period}</> : null}
            {s.scope ? <> · {SCOPE_LABEL[s.scope]}</> : null}
            {s.generatedAt ? (
              <>
                {' '}
                · data as of <time dateTime={s.generatedAt}>{timeFmt.format(new Date(s.generatedAt))}</time>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
