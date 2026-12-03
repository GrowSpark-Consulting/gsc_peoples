import { Router, type Request } from 'express';
import { PERMISSIONS } from '@gsc/contracts';
import type { PrismaClient } from '../../database/generated/client';
import type { TenantDb, TenantRunner } from '../../database/tenant';
import { requireAnyPermission } from '../../middleware/authorization/authorize';
import { NotFoundError } from '../../shared/errors';
import { toDateOnly } from '../attendance/attendance.rules';
import type { CompanyCalendar } from '../attendance/month';
import { resolveTeamEmployeeIds } from '../authorization/team-scope';
import { availableDays } from '../leave/leave.rules';
import { NOT_INACTIVE, companyPendingLeaveWhere, countToday, loadCalendar, managerPendingLeaveWhere, todayStatuses, workingWhere } from './workforce-metrics';

/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant facade returns untyped rows */

/**
 * DASH-001..003. Every number is a live query inside the caller's tenant; a database failure is an error response,
 * never a zero. Attendance states use the same policy as the attendance overview, so the counts match its list.
 */
export function createDashboardRouter(_prisma: PrismaClient, tenantRunner: TenantRunner, options: { now?: () => Date } = {}): Router {
  const router = Router();
  const run = tenantRunner;
  const clock = options.now ?? (() => new Date());
  const ctx = (req: Request) => ({ companyId: req.user!.companyId });

  const calendarOf = (db: TenantDb) => loadCalendar(db, clock());
  const todayCounts = async (db: TenantDb, calendar: CompanyCalendar, ids: string[]) => countToday(await todayStatuses(db, calendar, ids));

  router.get('/hr', requireAnyPermission(PERMISSIONS.DASHBOARD_READ_ALL), async (req, res) => {
    const data = await run(ctx(req), async (db) => {
      const calendar = await calendarOf(db);
      const { today } = calendar;
      const since = new Date(today.getTime() - 30 * 86_400_000);
      const [totalEmployees, working, pendingLeaves, pendingCorrections, joiners, activity] = await Promise.all([
        // EMP-006: Inactive people are excluded from counts.
        db.employee.count({ where: NOT_INACTIVE }),
        db.employee.findMany({ where: workingWhere(today), select: { id: true } }),
        // The caller's own requests are not theirs to approve.
        db.leaveRequest.count({ where: companyPendingLeaveWhere(req.user!.employeeId ?? null) }),
        db.attendanceCorrection.count({ where: { status: 'PENDING', ...(req.user!.employeeId ? { employeeId: { not: req.user!.employeeId } } : {}) } }),
        db.employee.findMany({
          where: { status: { notIn: ['INACTIVE', 'TERMINATED'] }, joiningDate: { gte: since, lte: today } },
          orderBy: [{ joiningDate: 'desc' }, { lastName: 'asc' }],
          select: { id: true, firstName: true, lastName: true, employeeNumber: true, joiningDate: true },
        }),
        // Only who did what and when: the old and new values are for the Super Admin audit log (SET-004).
        db.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, action: true, entity: true, entityId: true, createdAt: true, actor: { select: { name: true } } } }),
      ]);
      const counts = await todayCounts(db, calendar, (working as { id: string }[]).map((e) => e.id));
      return {
        totalEmployees,
        activeEmployees: working.length,
        presentToday: counts.present,
        absentToday: counts.absent,
        notYetInToday: counts.notYetIn,
        onLeaveToday: counts.onLeave,
        pendingApprovals: pendingLeaves + pendingCorrections,
        joinersLast30Days: joiners.length,
        joiners: (joiners as any[]).map((j) => ({ id: j.id, name: `${j.firstName} ${j.lastName}`.trim(), employeeNumber: j.employeeNumber, joiningDate: toDateOnly(j.joiningDate) })),
        recentActivities: (activity as any[]).map((a) => ({ id: a.id, action: a.action, entity: a.entity, entityId: a.entityId, createdAt: a.createdAt, actorName: a.actor?.name ?? null })),
      };
    });
    res.json({ data });
  });

  router.get('/manager', requireAnyPermission(PERMISSIONS.DASHBOARD_READ_TEAM), async (req, res) => {
    const employeeId = req.user!.employeeId;
    if (!employeeId) throw new NotFoundError('Employee profile not found');
    const data = await run(ctx(req), async (db) => {
      const calendar = await calendarOf(db);
      const { today } = calendar;
      // DASH-002: direct and indirect reports.
      const teamIds = await resolveTeamEmployeeIds(db, employeeId);
      const [members, working] = await Promise.all([
        db.employee.count({ where: { id: { in: teamIds }, status: { notIn: ['INACTIVE', 'TERMINATED'] } } }),
        db.employee.findMany({ where: { AND: [{ id: { in: teamIds } }, workingWhere(today)] }, select: { id: true } }),
      ]);
      const pendingWhere = await managerPendingLeaveWhere(db, { userId: req.user!.userId, employeeId }, teamIds);
      const [pendingLeaves, pendingCorrections, upcoming] = await Promise.all([
        // The same routing as the approval queue.
        db.leaveRequest.count({ where: pendingWhere }),
        db.attendanceCorrection.count({ where: { status: 'PENDING', employeeId: { in: teamIds } } }),
        db.leaveRequest.findMany({
          where: { employeeId: { in: teamIds }, status: { in: ['APPROVED', 'PENDING'] }, endDate: { gte: today } },
          orderBy: { startDate: 'asc' },
          take: 20,
          include: { employee: { select: { firstName: true, lastName: true } }, leaveType: { select: { name: true } } },
        }),
      ]);
      const counts = await todayCounts(db, calendar, (working as { id: string }[]).map((e) => e.id));
      return {
        teamMembers: members,
        teamAttendance: counts,
        pendingApprovals: pendingLeaves + pendingCorrections,
        teamLeaveCalendar: (upcoming as any[]).map((r) => ({
          id: r.id,
          employeeId: r.employeeId,
          employeeName: `${r.employee.firstName} ${r.employee.lastName}`.trim(),
          leaveTypeName: r.leaveType.name,
          startDate: toDateOnly(r.startDate),
          endDate: toDateOnly(r.endDate),
          dayType: r.dayType,
          days: r.days,
          status: r.status,
        })),
      };
    });
    res.json({ data });
  });

  router.get('/employee', requireAnyPermission(PERMISSIONS.DASHBOARD_READ_SELF), async (req, res) => {
    const employeeId = req.user!.employeeId;
    if (!employeeId) throw new NotFoundError('Employee profile not found');
    const data = await run(ctx(req), async (db) => {
      const { today } = await calendarOf(db);
      const year = today.getUTCFullYear();
      const [profile, todayAttendance, types, balances, requests, notifications] = await Promise.all([
        db.employee.findFirst({ where: { id: employeeId }, select: { id: true, firstName: true, lastName: true, employeeNumber: true, workEmail: true, status: true, jobTitle: true } }),
        db.attendanceRecord.findFirst({ where: { employeeId, date: today } }),
        db.leaveType.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } }),
        db.leaveBalance.findMany({ where: { employeeId, year } }),
        db.leaveRequest.findMany({ where: { employeeId }, orderBy: { createdAt: 'desc' }, take: 10, include: { leaveType: { select: { name: true } } } }),
        db.notification.findMany({ where: { userId: req.user!.userId }, orderBy: { createdAt: 'desc' }, take: 10 }),
      ]);
      // DASH-003: the button shows the true server state.
      const action = !todayAttendance?.checkInAt ? ('CHECK_IN' as const) : !todayAttendance.checkOutAt ? ('CHECK_OUT' as const) : ('DONE' as const);
      const byType = new Map<string, any>((balances as any[]).map((b) => [b.leaveTypeId, b]));
      return {
        profileSummary: profile,
        attendanceState: { action, today: todayAttendance },
        leaveBalances: (types as any[]).map((t) => {
          const b = byType.get(t.id) ?? { allocated: t.annualAllocation, adjusted: 0, used: 0, pendingReserved: 0 };
          return { leaveTypeId: t.id, leaveTypeName: t.name, year, allocated: b.allocated, adjusted: b.adjusted, used: b.used, pending: b.pendingReserved, available: availableDays(b) };
        }),
        leaveRequests: (requests as any[]).map((r) => ({ ...r, leaveTypeName: r.leaveType?.name })),
        notifications,
      };
    });
    res.json({ data });
  });

  return router;
}
