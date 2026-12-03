// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiNoticeVersion, permissionsForRole } from '@gsc/contracts';
import { apiError, mockApi } from '@/test/api-mock';
import { InsightsPage } from './insights-page';

const session = vi.hoisted(() => ({
  permissions: [] as string[],
  employeeId: 'e-1' as string | null,
}));

vi.mock('@/hooks/use-session', async () => {
  const { PERMISSIONS: P } = await import('@gsc/contracts');
  return {
    PERMISSIONS: P,
    useSession: () => ({
      status: 'ready',
      session: { permissions: session.permissions, employeeId: session.employeeId },
    }),
  };
});

afterEach(() => vi.unstubAllGlobals());

const meta = (scope: 'company' | 'team' | 'self') => ({
  scope,
  period: { from: '2026-11-04', to: '2026-12-03', days: 30 },
  previousPeriod: { from: '2026-10-05', to: '2026-11-03', days: 30 },
  granularity: 'day' as const,
  asOf: '2026-12-03',
  generatedAt: '2026-12-03T10:00:00.000Z',
  timezone: 'UTC',
  minGroupSize: 5,
  notes: [],
});

describe('InsightsPage', () => {
  it('renders company insights with suppressed rows and handles AI notice + rephrase', async () => {
    session.permissions = [...permissionsForRole('HR_ADMIN')];
    session.employeeId = 'e-1';
    const NOTICE = aiNoticeVersion({ processorKey: 'groq', retentionDays: null });
    let worded = false;

    mockApi({
      'GET /insights/overview': {
        body: {
          data: {
            meta: meta('company'),
            headcount: { current: 12, expectedAtWork: 11, basis: 'snapshot' },
            joiners: { current: 2, previous: 1, basis: 'period' },
            exits: { current: 1, previous: 0, basis: 'period' },
            turnover: { currentPercent: 8.3, previousPercent: 0, averageHeadcount: 12, basis: 'reconstructed' },
            headcountTrend: { basis: 'reconstructed', points: [{ date: '2026-12-03', headcount: 12 }] },
            byDepartment: [
              { hidden: false, label: 'Engineering', people: 9, value: 9, rate: 75 },
              { hidden: true, label: 'Finance' },
            ],
            byStatus: [{ hidden: true, label: 'ACTIVE' }],
            byEmploymentType: [{ hidden: true, label: 'FULL_TIME' }],
            dataQuality: { missingJoiningDate: 0, exitedWithoutExitDate: 0 },
          },
        },
      },
      'GET /insights/attendance': {
        body: {
          data: {
            meta: meta('company'),
            current: { presentDays: 100, absentDays: 5, onLeaveDays: 2, holidayDays: 0, missingCheckouts: 0, hoursWorked: 800, attendanceRate: 95.2, peopleCovered: 12 },
            previous: { presentDays: 95, absentDays: 10, onLeaveDays: 2, holidayDays: 0, missingCheckouts: 0, hoursWorked: 760, attendanceRate: 90.5, peopleCovered: 12 },
            rateChange: 4.7,
            series: [{ date: '2026-12-03', presentDays: 10, absentDays: 0, onLeaveDays: 0, attendanceRate: 100 }],
            byDepartment: [],
          },
        },
      },
      'GET /insights/leave': {
        body: {
          data: {
            meta: meta('company'),
            current: { approvedDays: 10, peopleOnLeave: 5, requestsSubmitted: 6 },
            previous: { approvedDays: 5, peopleOnLeave: 3, requestsSubmitted: 3 },
            approvedDaysChange: 100,
            pending: { now: 6, olderThan7Days: 5 },
            series: [],
            byType: [],
            pendingByDepartment: [],
            utilization: { year: 2026, entitledDays: 200, usedDays: 40, percent: 20 },
            upcoming: { days: 14, rows: [], total: 0 },
          },
        },
      },
      'GET /insights/onboarding': {
        body: {
          data: {
            meta: meta('company'),
            totals: { employees: 2, tasks: 4, completedTasks: 2, completionPercent: 50, pendingTasks: 2, overdueTasks: 1, completedLate: 0, withoutDueDate: 0, employeesWithOverdue: 1 },
            cohorts: { current: { employees: 2, onTimePercent: 50 }, previous: { employees: 0, onTimePercent: null }, change: null },
            overdueByDepartment: [],
            employees: [],
            employeesTotal: 2,
          },
        },
      },
      'GET /insights/observations': {
        body: {
          data: {
            meta: {
              scope: 'company',
              period: { from: '2026-11-01', to: '2026-11-30', days: 30 },
              previousPeriod: { from: '2026-10-01', to: '2026-10-31', days: 31 },
              generatedAt: '2026-12-03T10:00:00.000Z',
              minGroupSize: 5,
            },
            observations: [
              {
                id: 'c1',
                kind: 'pending_leave_waiting',
                area: 'leave',
                text: '5 of 6 pending leave requests have been waiting more than 7 days.',
                wording: 'server',
                facts: { olderThan7Days: 5, totalPending: 6, thresholdDays: 7 },
              },
            ],
            insufficient: [],
            ai: { status: 'not_requested', rejected: 0 },
          },
        },
      },
      'POST /ai/insights/observations': () => {
        if (!worded) {
          return apiError(428, 'AI_NOTICE_REQUIRED', 'Please read and accept the AI privacy notice first.');
        }
        return {
          body: {
            data: {
              meta: {
                scope: 'company',
                period: { from: '2026-11-01', to: '2026-11-30', days: 30 },
                previousPeriod: { from: '2026-10-01', to: '2026-10-31', days: 31 },
                generatedAt: '2026-12-03T10:00:00.000Z',
                minGroupSize: 5,
              },
              observations: [
                {
                  id: 'c1',
                  kind: 'pending_leave_waiting',
                  area: 'leave',
                  text: 'Out of 6 pending requests, 5 have waited over 7 days.',
                  wording: 'ai',
                  facts: { olderThan7Days: 5, totalPending: 6, thresholdDays: 7 },
                },
              ],
              insufficient: [],
              ai: { status: 'ok', rejected: 0 },
            },
          },
        };
      },
      'GET /ai/notice': {
        body: { data: { version: NOTICE, acknowledgedAt: null, terms: { processor: 'Groq', retentionDays: null, hrData: false } } },
      },
      'POST /ai/notice': () => {
        worded = true;
        return {
          body: { data: { version: NOTICE, acknowledgedAt: '2026-12-03T10:01:00.000Z', terms: { processor: 'Groq', retentionDays: null, hrData: false } } },
        };
      },
    });

    const user = userEvent.setup();
    render(<InsightsPage />);

    expect(await screen.findByText('Workforce overview')).toBeInTheDocument();
    expect(screen.getByText('Engineering')).toBeInTheDocument();
    expect(screen.getAllByText('Hidden (small group)').length).toBeGreaterThan(0);
    expect(screen.getByText('5 of 6 pending leave requests have been waiting more than 7 days.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Rephrase with AI/i }));
    expect(await screen.findByText('Before you use the AI assistant')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /I understand, continue/i }));
    await waitFor(() => {
      expect(screen.getByText('Out of 6 pending requests, 5 have waited over 7 days.')).toBeInTheDocument();
    });
    expect(screen.getByText('AI worded')).toBeInTheDocument();
  });

  it('hides overview and observations for employee role', async () => {
    session.permissions = [...permissionsForRole('EMPLOYEE')];
    session.employeeId = 'e-emp';

    mockApi({
      'GET /insights/attendance': {
        body: {
          data: {
            meta: meta('self'),
            current: { presentDays: 10, absentDays: 0, onLeaveDays: 0, holidayDays: 0, missingCheckouts: 0, hoursWorked: 80, attendanceRate: 100, peopleCovered: 1 },
            previous: { presentDays: 10, absentDays: 0, onLeaveDays: 0, holidayDays: 0, missingCheckouts: 0, hoursWorked: 80, attendanceRate: 100, peopleCovered: 1 },
            rateChange: 0,
            series: [],
            byDepartment: [],
          },
        },
      },
      'GET /insights/leave': {
        body: {
          data: {
            meta: meta('self'),
            current: { approvedDays: 1, peopleOnLeave: 1, requestsSubmitted: 1 },
            previous: { approvedDays: 0, peopleOnLeave: 0, requestsSubmitted: 0 },
            approvedDaysChange: null,
            pending: { now: 0, olderThan7Days: 0 },
            series: [],
            byType: [],
            pendingByDepartment: [],
            utilization: { year: 2026, entitledDays: 20, usedDays: 1, percent: 5 },
            upcoming: { days: 14, rows: [], total: 0 },
          },
        },
      },
      'GET /insights/onboarding': {
        body: {
          data: {
            meta: meta('self'),
            totals: { employees: 1, tasks: 2, completedTasks: 2, completionPercent: 100, pendingTasks: 0, overdueTasks: 0, completedLate: 0, withoutDueDate: 0, employeesWithOverdue: 0 },
            cohorts: { current: { employees: 0, onTimePercent: null }, previous: { employees: 0, onTimePercent: null }, change: null },
            overdueByDepartment: [],
            employees: [],
            employeesTotal: 1,
          },
        },
      },
    });

    render(<InsightsPage />);
    expect(await screen.findByText('Attendance analytics')).toBeInTheDocument();
    expect(screen.queryByText('Workforce overview')).not.toBeInTheDocument();
    expect(screen.queryByText('Key observations')).not.toBeInTheDocument();
  });
});
