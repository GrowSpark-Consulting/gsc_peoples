'use client';

import type {
  InsightGroupRow,
  InsightsAttendance,
  InsightsLeave,
  InsightsObservations,
  InsightsOnboarding,
  InsightsOverview,
  ObservationPeriod,
} from '@gsc/contracts';
import { EyeOff, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AccessDeniedState, ErrorState } from '@/components/shared/data-states';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { PERMISSIONS, useSession } from '@/hooks/use-session';
import { describeApiError } from '@/lib/api-client';
import { ApiError } from '@/modules/employees/errors';
import { acknowledgeAiNotice, getAiNotice } from '@/modules/ai/api';
import { PrivacyNotice } from '@/modules/ai/components/privacy-notice';
import type { AiNoticeStatus } from '@/modules/ai/types';
import {
  getInsightsAttendance,
  getInsightsLeave,
  getInsightsObservations,
  getInsightsOnboarding,
  getInsightsOverview,
  wordInsightsObservations,
} from './api';

type Preset = '30d' | '90d' | '365d' | 'custom';

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function presetDates(preset: Exclude<Preset, 'custom'>): { from: string; to: string } {
  const end = new Date();
  const days = preset === '30d' ? 29 : preset === '90d' ? 89 : 364;
  const start = new Date(end.getTime() - days * 86_400_000);
  return { from: isoDay(start), to: isoDay(end) };
}

function hasAll(perms: readonly string[], req: readonly string[]) {
  return req.every((p) => perms.includes(p));
}

function MetricCard({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <div className="text-caption font-medium text-muted">{label}</div>
      <div className="mt-1 text-h2 font-semibold text-ink">{value}</div>
      {sub ? <div className="mt-1 text-caption text-muted">{sub}</div> : null}
    </div>
  );
}

function GroupBreakdown({
  title,
  rows,
  unit,
  showRate = false,
}: {
  title: string;
  rows: readonly InsightGroupRow[];
  unit?: string;
  showRate?: boolean;
}) {
  const maxVal = Math.max(
    1,
    ...rows.filter((r): r is Extract<InsightGroupRow, { hidden: false }> => !r.hidden).map((r) => (showRate && r.rate !== null ? r.rate : r.value)),
  );
  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <h3 className="text-small font-semibold text-ink">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-caption text-muted">No records in this period.</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2.5">
          {rows.map((r) => {
            if (r.hidden) {
              return (
                <li key={r.label} className="flex items-center justify-between gap-3 text-caption text-muted">
                  <span className="truncate font-medium text-ink">{r.label}</span>
                  <span className="inline-flex items-center gap-1 rounded bg-sunken px-2 py-0.5 text-caption text-muted">
                    <EyeOff className="size-3" aria-hidden />
                    Hidden (small group)
                  </span>
                </li>
              );
            }
            const barValue = showRate && r.rate !== null ? r.rate : r.value;
            const widthPct = Math.max(4, Math.min(100, Math.round((barValue / maxVal) * 100)));
            return (
              <li key={r.label} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2 text-caption">
                  <span className="truncate font-medium text-ink">{r.label}</span>
                  <span className="shrink-0 text-muted">
                    {showRate && r.rate !== null ? `${r.rate}%` : `${r.value}${unit ? ` ${unit}` : ''}`}
                    {` (${r.people})`}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sunken">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${widthPct}%` }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function MiniSeriesStrip({
  title,
  points,
}: {
  title: string;
  points: readonly { label: string; value: number; display: string }[];
}) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <h3 className="text-small font-semibold text-ink">{title}</h3>
      {points.length === 0 ? (
        <p className="mt-2 text-caption text-muted">No data points in this period.</p>
      ) : (
        <div className="mt-3 flex h-20 items-end gap-1" role="list" aria-label={title}>
          {points.map((p) => {
            const h = Math.max(6, Math.round((p.value / max) * 100));
            return (
              <div
                key={p.label}
                role="listitem"
                title={`${p.label}: ${p.display}`}
                className="flex-1 rounded-t bg-primary/80 transition-opacity hover:bg-primary"
                style={{ height: `${h}%` }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export function InsightsPage() {
  const sessionState = useSession();
  const sessionLoading = sessionState.status === 'loading';
  const session = sessionState.status === 'ready' ? sessionState.session : null;
  const perms = useMemo(() => session?.permissions ?? [], [session?.permissions]);
  const hasEmp = Boolean(session?.employeeId);

  const canOverview =
    hasAll(perms, [PERMISSIONS.DASHBOARD_READ_ALL, PERMISSIONS.EMPLOYEE_READ_ALL]) ||
    (hasEmp && hasAll(perms, [PERMISSIONS.DASHBOARD_READ_TEAM, PERMISSIONS.EMPLOYEE_READ_TEAM]));
  const canAttendance =
    hasAll(perms, [PERMISSIONS.DASHBOARD_READ_ALL, PERMISSIONS.ATTENDANCE_READ_ALL]) ||
    (hasEmp &&
      (hasAll(perms, [PERMISSIONS.DASHBOARD_READ_TEAM, PERMISSIONS.ATTENDANCE_READ_TEAM]) ||
        hasAll(perms, [PERMISSIONS.DASHBOARD_READ_SELF, PERMISSIONS.ATTENDANCE_READ_SELF])));
  const canLeave =
    hasAll(perms, [PERMISSIONS.DASHBOARD_READ_ALL, PERMISSIONS.LEAVE_READ_ALL]) ||
    (hasEmp &&
      (hasAll(perms, [PERMISSIONS.DASHBOARD_READ_TEAM, PERMISSIONS.LEAVE_READ_TEAM]) ||
        hasAll(perms, [PERMISSIONS.DASHBOARD_READ_SELF, PERMISSIONS.LEAVE_READ_SELF])));
  const canOnboarding =
    hasAll(perms, [PERMISSIONS.DASHBOARD_READ_ALL, PERMISSIONS.ONBOARDING_READ_ALL]) ||
    (hasEmp && hasAll(perms, [PERMISSIONS.DASHBOARD_READ_SELF, PERMISSIONS.ONBOARDING_READ_SELF]));
  const canObservations =
    hasAll(perms, [PERMISSIONS.DASHBOARD_READ_ALL, PERMISSIONS.EMPLOYEE_READ_ALL, PERMISSIONS.ATTENDANCE_READ_ALL, PERMISSIONS.LEAVE_READ_ALL]) ||
    (hasEmp && hasAll(perms, [PERMISSIONS.DASHBOARD_READ_TEAM, PERMISSIONS.EMPLOYEE_READ_TEAM, PERMISSIONS.ATTENDANCE_READ_TEAM, PERMISSIONS.LEAVE_READ_TEAM]));
  const canAiWord = perms.includes(PERMISSIONS.AI_CHAT);

  const anyAccess = canOverview || canAttendance || canLeave || canOnboarding || canObservations;

  const [preset, setPreset] = useState<Preset>('30d');
  const [from, setFrom] = useState(() => presetDates('30d').from);
  const [to, setTo] = useState(() => presetDates('30d').to);
  const [obsPeriod, setObsPeriod] = useState<ObservationPeriod>('last_month');

  const [overview, setOverview] = useState<InsightsOverview | null>(null);
  const [attendance, setAttendance] = useState<InsightsAttendance | null>(null);
  const [leave, setLeave] = useState<InsightsLeave | null>(null);
  const [onboarding, setOnboarding] = useState<InsightsOnboarding | null>(null);
  const [observations, setObservations] = useState<InsightsObservations | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [aiPending, setAiPending] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [noticeRequired, setNoticeRequired] = useState<AiNoticeStatus | null>(null);
  const [noticePending, setNoticePending] = useState(false);

  const selectPreset = (next: Exclude<Preset, 'custom'>) => {
    setPreset(next);
    const d = presetDates(next);
    setFrom(d.from);
    setTo(d.to);
  };

  useEffect(() => {
    if (sessionLoading || !anyAccess) return;
    let active = true;
    const query = { from, to };
    Promise.all([
      canOverview ? getInsightsOverview(query) : Promise.resolve(null),
      canAttendance ? getInsightsAttendance(query) : Promise.resolve(null),
      canLeave ? getInsightsLeave(query) : Promise.resolve(null),
      canOnboarding ? getInsightsOnboarding(query) : Promise.resolve(null),
    ])
      .then(([ov, at, lv, onb]) => {
        if (!active) return;
        setOverview(ov);
        setAttendance(at);
        setLeave(lv);
        setOnboarding(onb);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(describeApiError(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sessionLoading, anyAccess, canOverview, canAttendance, canLeave, canOnboarding, from, to, reloadTick]);

  useEffect(() => {
    if (sessionLoading || !canObservations) return;
    let active = true;
    getInsightsObservations(obsPeriod)
      .then((obs) => {
        if (!active) return;
        setObservations(obs);
      })
      .catch((err) => {
        if (!active) return;
        setAiError(describeApiError(err));
      });
    return () => {
      active = false;
    };
  }, [sessionLoading, canObservations, obsPeriod]);

  const handleRephraseWithAi = async () => {
    setAiPending(true);
    setAiError(null);
    try {
      const res = await wordInsightsObservations(obsPeriod);
      setObservations(res);
      setNoticeRequired(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'AI_NOTICE_REQUIRED') {
        try {
          const notice = await getAiNotice();
          setNoticeRequired(notice);
        } catch (nErr) {
          setAiError(describeApiError(nErr));
        }
      } else {
        setAiError(describeApiError(err));
      }
    } finally {
      setAiPending(false);
    }
  };

  const handleAcceptNotice = async () => {
    if (!noticeRequired) return;
    setNoticePending(true);
    setAiError(null);
    try {
      await acknowledgeAiNotice(noticeRequired.version);
      setNoticeRequired(null);
      await handleRephraseWithAi();
    } catch (err) {
      setAiError(describeApiError(err));
    } finally {
      setNoticePending(false);
    }
  };

  if (sessionLoading) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (!anyAccess) {
    return <AccessDeniedState />;
  }

  const activeMeta = overview?.meta ?? attendance?.meta ?? leave?.meta ?? onboarding?.meta;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-h1 font-semibold text-ink">AI Insights</h1>
          <p className="text-small text-muted">
            Server-computed workforce analytics with privacy protection for small groups.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(['30d', '90d', '365d'] as const).map((p) => (
            <Button
              key={p}
              variant={preset === p ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => selectPreset(p)}
            >
              {p === '30d' ? 'Last 30 days' : p === '90d' ? 'Last 90 days' : 'Last 12 months'}
            </Button>
          ))}
          <input
            type="date"
            aria-label="From date"
            value={from}
            onChange={(e) => {
              setPreset('custom');
              setFrom(e.target.value);
            }}
            className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-caption text-ink"
          />
          <input
            type="date"
            aria-label="To date"
            value={to}
            onChange={(e) => {
              setPreset('custom');
              setTo(e.target.value);
            }}
            className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-caption text-ink"
          />
        </div>
      </div>

      {error ? <ErrorState message={error} onRetry={() => setReloadTick((t) => t + 1)} /> : null}
      {loading && !activeMeta ? <Skeleton className="h-48 w-full" /> : null}

      {canObservations ? (
        <section aria-labelledby="insights-observations-heading" className="rounded-lg border border-border bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id="insights-observations-heading" className="text-h3 font-semibold text-ink">
                Key observations
              </h2>
              <p className="text-caption text-muted">
                Deterministic findings over completed periods. Protected small groups are never included.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Observation period"
                value={obsPeriod}
                onChange={(e) => setObsPeriod(e.target.value as ObservationPeriod)}
                className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-caption text-ink"
              >
                <option value="last_month">Last calendar month</option>
                <option value="last_4_weeks">Last 4 weeks</option>
              </select>
              {canAiWord ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleRephraseWithAi}
                  loading={aiPending}
                  loadingText="Rephrasing…"
                  disabled={!observations || observations.observations.length === 0}
                >
                  <Sparkles className="mr-1.5 size-3.5" aria-hidden />
                  Rephrase with AI
                </Button>
              ) : null}
            </div>
          </div>

          {aiError ? (
            <Alert variant="danger" className="mt-3">
              {aiError}
            </Alert>
          ) : null}

          {noticeRequired ? (
            <div className="mt-4">
              <PrivacyNotice
                terms={noticeRequired.terms}
                onAccept={handleAcceptNotice}
                pending={noticePending}
                error={null}
              />
            </div>
          ) : null}

          {observations ? (
            <div className="mt-4 flex flex-col gap-3">
              {observations.ai.status !== 'not_requested' ? (
                <div className="text-caption text-muted">
                  Wording status: <span className="font-medium text-ink">{observations.ai.status}</span>
                  {observations.ai.rejected > 0 ? ` (${observations.ai.rejected} rejected by validation)` : ''}
                </div>
              ) : null}
              {observations.observations.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {observations.observations.map((o) => (
                    <li key={o.id} className="flex items-start justify-between gap-3 rounded-md bg-sunken px-3.5 py-2.5 text-small text-ink">
                      <span>{o.text}</span>
                      <Badge variant={o.wording === 'ai' ? 'accent' : 'neutral'}>
                        {o.wording === 'ai' ? 'AI worded' : 'Server'}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-small text-muted">No observations met the reporting and privacy thresholds for this period.</p>
              )}
              {observations.insufficient.length > 0 ? (
                <ul className="flex flex-col gap-1 text-caption text-muted">
                  {observations.insufficient.map((item) => (
                    <li key={item.area}>
                      <span className="font-medium capitalize text-ink">{item.area}:</span> {item.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {overview ? (
        <section aria-labelledby="insights-overview-heading" className="flex flex-col gap-4">
          <h2 id="insights-overview-heading" className="text-h2 font-semibold text-ink">
            Workforce overview
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard label="Current headcount" value={overview.headcount.current} sub={`${overview.headcount.expectedAtWork} expected at work`} />
            <MetricCard label="Joiners" value={overview.joiners.current} sub={`Previous period: ${overview.joiners.previous}`} />
            <MetricCard label="Exits" value={overview.exits.current} sub={`Previous period: ${overview.exits.previous}`} />
            <MetricCard
              label="Turnover"
              value={overview.turnover.currentPercent !== null ? `${overview.turnover.currentPercent}%` : 'N/A'}
              sub={`Avg headcount: ${overview.turnover.averageHeadcount}`}
            />
          </div>
          <MiniSeriesStrip
            title="Reconstructed headcount trend"
            points={overview.headcountTrend.points.map((p) => ({ label: p.date, value: p.headcount, display: String(p.headcount) }))}
          />
          <div className="grid gap-4 lg:grid-cols-3">
            <GroupBreakdown title="By department" rows={overview.byDepartment} unit="people" />
            <GroupBreakdown title="By status" rows={overview.byStatus} unit="people" />
            <GroupBreakdown title="By employment type" rows={overview.byEmploymentType} unit="people" />
          </div>
        </section>
      ) : null}

      {attendance ? (
        <section aria-labelledby="insights-attendance-heading" className="flex flex-col gap-4">
          <h2 id="insights-attendance-heading" className="text-h2 font-semibold text-ink">
            Attendance analytics
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Attendance rate"
              value={attendance.current.attendanceRate !== null ? `${attendance.current.attendanceRate}%` : 'N/A'}
              sub={attendance.rateChange !== null ? `Change: ${attendance.rateChange > 0 ? '+' : ''}${attendance.rateChange} pts` : undefined}
            />
            <MetricCard label="Present days" value={attendance.current.presentDays} sub={`${attendance.current.hoursWorked} hrs worked`} />
            <MetricCard label="Absent days" value={attendance.current.absentDays} sub={`${attendance.current.missingCheckouts} missing checkouts`} />
            <MetricCard label="On leave days" value={attendance.current.onLeaveDays} sub={`${attendance.current.peopleCovered} people covered`} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <MiniSeriesStrip
              title="Attendance rate trend"
              points={attendance.series.map((s) => ({
                label: s.date,
                value: s.attendanceRate ?? 0,
                display: s.attendanceRate !== null ? `${s.attendanceRate}%` : 'N/A',
              }))}
            />
            {attendance.byDepartment.length > 0 ? (
              <GroupBreakdown title="Attendance rate by department" rows={attendance.byDepartment} showRate />
            ) : null}
          </div>
        </section>
      ) : null}

      {leave ? (
        <section aria-labelledby="insights-leave-heading" className="flex flex-col gap-4">
          <h2 id="insights-leave-heading" className="text-h2 font-semibold text-ink">
            Leave analytics
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Approved leave days"
              value={leave.current.approvedDays}
              sub={leave.approvedDaysChange !== null ? `Change: ${leave.approvedDaysChange > 0 ? '+' : ''}${leave.approvedDaysChange}%` : undefined}
            />
            <MetricCard label="People on leave" value={leave.current.peopleOnLeave} sub={`${leave.current.requestsSubmitted} requests submitted`} />
            <MetricCard label="Pending approvals" value={leave.pending.now} sub={`${leave.pending.olderThan7Days} waiting > 7 days`} />
            <MetricCard
              label={`Utilization (${leave.utilization.year})`}
              value={leave.utilization.percent !== null ? `${leave.utilization.percent}%` : 'N/A'}
              sub={`${leave.utilization.usedDays} / ${leave.utilization.entitledDays} days`}
            />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <GroupBreakdown title="Approved days by leave type" rows={leave.byType} unit="days" />
            {leave.pendingByDepartment.length > 0 ? (
              <GroupBreakdown title="Pending requests by department" rows={leave.pendingByDepartment} unit="requests" />
            ) : null}
          </div>
        </section>
      ) : null}

      {onboarding ? (
        <section aria-labelledby="insights-onboarding-heading" className="flex flex-col gap-4">
          <h2 id="insights-onboarding-heading" className="text-h2 font-semibold text-ink">
            Onboarding analytics
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Task completion"
              value={onboarding.totals.completionPercent !== null ? `${onboarding.totals.completionPercent}%` : 'N/A'}
              sub={`${onboarding.totals.completedTasks} / ${onboarding.totals.tasks} tasks`}
            />
            <MetricCard label="Overdue tasks" value={onboarding.totals.overdueTasks} sub={`${onboarding.totals.employeesWithOverdue} employees with overdue`} />
            <MetricCard
              label="Cohort on-time rate"
              value={onboarding.cohorts.current.onTimePercent !== null ? `${onboarding.cohorts.current.onTimePercent}%` : 'N/A'}
              sub={`${onboarding.cohorts.current.employees} joiners in period`}
            />
            <MetricCard label="Onboarding employees" value={onboarding.employeesTotal} sub={`${onboarding.totals.withoutDueDate} tasks without due date`} />
          </div>
          {onboarding.overdueByDepartment.length > 0 ? (
            <GroupBreakdown title="Employees with overdue tasks by department" rows={onboarding.overdueByDepartment} unit="employees" />
          ) : null}
        </section>
      ) : null}

      {activeMeta ? (
        <footer className="rounded-lg border border-border bg-sunken p-4 text-caption text-muted">
          <div className="font-medium text-ink">
            Scope: {activeMeta.scope} · As of {activeMeta.asOf} · Privacy threshold: {activeMeta.minGroupSize} people
          </div>
          {activeMeta.notes.length > 0 ? (
            <ul className="mt-2 list-disc pl-5">
              {activeMeta.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}
