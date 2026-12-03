import type {
  InsightsAttendance,
  InsightsLeave,
  InsightsObservations,
  InsightsOnboarding,
  InsightsOverview,
  Observation,
  ObservationKind,
} from '@gsc/contracts';
import { SUPPRESSED, type GroupPrivacy } from '../ai/tools/group-privacy';
import { pct } from './insights.privacy';

/**
 * Deterministic observation candidates and privacy filtering.
 *
 * Every candidate is built ONLY from unsuppressed scope totals and unsuppressed `InsightGroupRow` entries.
 * If any underlying population or count is below `g.k` (or suppressed), the candidate is omitted so neither
 * the browser nor the optional AI wording endpoint ever sees a protected value.
 */

export interface ObservationInputs {
  scope: 'company' | 'team';
  overview: Omit<InsightsOverview, 'meta'>;
  attendance: Omit<InsightsAttendance, 'meta'>;
  leave: Omit<InsightsLeave, 'meta'>;
  onboarding: Omit<InsightsOnboarding, 'meta'> | null;
}

interface Candidate {
  kind: ObservationKind;
  area: Observation['area'];
  text: string;
  facts: Record<string, number | string>;
}

export function buildObservations(
  input: ObservationInputs,
  g: GroupPrivacy,
): Pick<InsightsObservations, 'observations' | 'insufficient'> {
  const candidates: Candidate[] = [];
  const insufficient: InsightsObservations['insufficient'] = [];
  const { overview, attendance, leave, onboarding } = input;

  // 1. Workforce: exits_change
  if (
    !g.tooSmall(overview.headcount.current) &&
    (overview.exits.current > 0 || overview.exits.previous > 0) &&
    g.count(overview.exits.current) !== SUPPRESSED &&
    g.count(overview.exits.previous) !== SUPPRESSED &&
    overview.exits.current !== overview.exits.previous
  ) {
    const dir = overview.exits.current > overview.exits.previous ? 'rose' : 'fell';
    candidates.push({
      kind: 'exits_change',
      area: 'workforce',
      text: `Recorded exits ${dir} from ${overview.exits.previous} in the previous period to ${overview.exits.current} in this period.`,
      facts: { currentExits: overview.exits.current, previousExits: overview.exits.previous },
    });
  } else {
    insufficient.push({
      area: 'workforce',
      reason: 'No reportable change in exits above the privacy threshold.',
    });
  }

  // 2. Attendance: attendance_rate_change + department_attendance_lower
  let attendanceAdded = 0;
  if (
    !g.tooSmall(attendance.current.peopleCovered) &&
    !g.tooSmall(attendance.previous.peopleCovered) &&
    attendance.current.attendanceRate !== null &&
    attendance.previous.attendanceRate !== null &&
    attendance.rateChange !== null &&
    Math.abs(attendance.rateChange) >= 2
  ) {
    const dir = attendance.rateChange > 0 ? 'increased' : 'decreased';
    candidates.push({
      kind: 'attendance_rate_change',
      area: 'attendance',
      text: `Attendance rate ${dir} by ${Math.abs(attendance.rateChange)} percentage points, from ${attendance.previous.attendanceRate}% to ${attendance.current.attendanceRate}%.`,
      facts: {
        currentRate: attendance.current.attendanceRate,
        previousRate: attendance.previous.attendanceRate,
        changePoints: attendance.rateChange,
        peopleCovered: attendance.current.peopleCovered,
      },
    });
    attendanceAdded += 1;
  }

  if (!g.tooSmall(attendance.current.peopleCovered) && attendance.current.attendanceRate !== null) {
    const lowerDept = attendance.byDepartment
      .filter((r): r is Extract<typeof r, { hidden: false }> => !r.hidden && r.rate !== null && r.rate <= attendance.current.attendanceRate! - 5)
      .sort((a, b) => a.rate! - b.rate!)[0];
    if (lowerDept) {
      candidates.push({
        kind: 'department_attendance_lower',
        area: 'attendance',
        text: `${lowerDept.label} recorded a ${lowerDept.rate}% attendance rate across ${lowerDept.people} people, compared with ${attendance.current.attendanceRate}% overall.`,
        facts: {
          department: lowerDept.label,
          departmentRate: lowerDept.rate!,
          overallRate: attendance.current.attendanceRate,
          people: lowerDept.people,
        },
      });
      attendanceAdded += 1;
    }
  }

  if (attendanceAdded === 0) {
    insufficient.push({
      area: 'attendance',
      reason: 'Attendance rates are stable or group sizes are below the privacy threshold.',
    });
  }

  // 3. Leave: leave_days_change, pending_leave_concentration, pending_leave_waiting
  let leaveAdded = 0;
  if (
    !g.tooSmall(leave.current.peopleOnLeave) &&
    (leave.previous.peopleOnLeave === 0 || !g.tooSmall(leave.previous.peopleOnLeave)) &&
    g.count(leave.current.peopleOnLeave) !== SUPPRESSED &&
    g.count(leave.previous.peopleOnLeave) !== SUPPRESSED &&
    leave.approvedDaysChange !== null &&
    Math.abs(leave.approvedDaysChange) >= 10
  ) {
    const dir = leave.approvedDaysChange > 0 ? 'increased' : 'decreased';
    candidates.push({
      kind: 'leave_days_change',
      area: 'leave',
      text: `Approved leave days ${dir} by ${Math.abs(leave.approvedDaysChange)}%, from ${leave.previous.approvedDays} to ${leave.current.approvedDays} days.`,
      facts: {
        currentDays: leave.current.approvedDays,
        previousDays: leave.previous.approvedDays,
        changePercent: leave.approvedDaysChange,
      },
    });
    leaveAdded += 1;
  }

  if (leave.pending.now > 0 && g.count(leave.pending.now) !== SUPPRESSED) {
    const topPendingDept = leave.pendingByDepartment
      .filter((r): r is Extract<typeof r, { hidden: false }> => !r.hidden && r.value >= 3)
      .sort((a, b) => b.value - a.value)[0];
    if (topPendingDept && topPendingDept.value / leave.pending.now >= 0.4) {
      const share = pct(topPendingDept.value, leave.pending.now) ?? 0;
      candidates.push({
        kind: 'pending_leave_concentration',
        area: 'leave',
        text: `${topPendingDept.label} accounts for ${topPendingDept.value} of ${leave.pending.now} pending leave requests (${share}%).`,
        facts: {
          department: topPendingDept.label,
          pendingRequests: topPendingDept.value,
          totalPending: leave.pending.now,
          sharePercent: share,
        },
      });
      leaveAdded += 1;
    }
  }

  if (
    leave.pending.olderThan7Days > 0 &&
    g.count(leave.pending.olderThan7Days) !== SUPPRESSED &&
    g.count(leave.pending.now) !== SUPPRESSED
  ) {
    candidates.push({
      kind: 'pending_leave_waiting',
      area: 'leave',
      text: `${leave.pending.olderThan7Days} of ${leave.pending.now} pending leave requests have been waiting more than 7 days.`,
      facts: {
        olderThan7Days: leave.pending.olderThan7Days,
        totalPending: leave.pending.now,
        thresholdDays: 7,
      },
    });
    leaveAdded += 1;
  }

  if (leaveAdded === 0) {
    insufficient.push({
      area: 'leave',
      reason: 'No notable leave shifts or pending backlogs above the privacy threshold.',
    });
  }

  // 4. Onboarding (company scope with onboarding access only)
  if (input.scope !== 'company' || !onboarding) {
    insufficient.push({
      area: 'onboarding',
      reason: 'Onboarding observations are available for company-wide HR access only.',
    });
  } else {
    let onboardingAdded = 0;
    if (
      !g.tooSmall(onboarding.cohorts.current.employees) &&
      !g.tooSmall(onboarding.cohorts.previous.employees) &&
      onboarding.cohorts.current.onTimePercent !== null &&
      onboarding.cohorts.previous.onTimePercent !== null &&
      onboarding.cohorts.change !== null &&
      Math.abs(onboarding.cohorts.change) >= 5
    ) {
      const dir = onboarding.cohorts.change > 0 ? 'improved' : 'dropped';
      candidates.push({
        kind: 'onboarding_on_time_change',
        area: 'onboarding',
        text: `On-time onboarding task completion ${dir} by ${Math.abs(onboarding.cohorts.change)} percentage points, from ${onboarding.cohorts.previous.onTimePercent}% to ${onboarding.cohorts.current.onTimePercent}%.`,
        facts: {
          currentPercent: onboarding.cohorts.current.onTimePercent,
          previousPercent: onboarding.cohorts.previous.onTimePercent,
          changePoints: onboarding.cohorts.change,
        },
      });
      onboardingAdded += 1;
    }

    if (
      !g.tooSmall(onboarding.totals.employees) &&
      onboarding.totals.employeesWithOverdue > 0 &&
      g.count(onboarding.totals.employeesWithOverdue) !== SUPPRESSED
    ) {
      candidates.push({
        kind: 'onboarding_overdue',
        area: 'onboarding',
        text: `${onboarding.totals.employeesWithOverdue} of ${onboarding.totals.employees} onboarding employees have overdue tasks (${onboarding.totals.overdueTasks} tasks overdue).`,
        facts: {
          employeesWithOverdue: onboarding.totals.employeesWithOverdue,
          overdueTasks: onboarding.totals.overdueTasks,
          totalEmployees: onboarding.totals.employees,
        },
      });
      onboardingAdded += 1;
    }

    if (onboardingAdded === 0) {
      insufficient.push({
        area: 'onboarding',
        reason: 'Onboarding cohorts are stable or below the privacy threshold.',
      });
    }
  }

  const observations: Observation[] = candidates.slice(0, 12).map((c, i) => ({
    id: `c${i + 1}`,
    kind: c.kind,
    area: c.area,
    text: c.text.slice(0, 280),
    wording: 'server' as const,
    facts: c.facts,
  }));

  return { observations, insufficient };
}
