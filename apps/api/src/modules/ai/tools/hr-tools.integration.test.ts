/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are JSON */
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiChatResponseSchema, aiNoticeVersion, permissionsForRole, type RoleKey } from '@gsc/contracts';
import { Harness, id } from '../../../test/integration/api-harness';
import { connect, TEST_DB, testUrl } from '../../../test/integration/helpers';
import type { TenantRunner } from '../../../database/tenant';
import { createFakeProvider } from '../testing/in-memory-ai-store';
import type { ToolRunner } from './tool-runner';
import type { ToolCaller } from './tool.types';

/**
 * The HR data tools against REAL PostgreSQL (scratch database), as the runtime role hr_app with row-level security:
 * synthetic company A (two departments, a manager with a two-person team, attendance, leave, onboarding) and company
 * B with look-alike data. Every number asserted below is the figure the HR screens compute for the same data.
 *
 * Small-group suppression (k = 5, the default) is on, as in production: company A has only 7 people, so most counts
 * the PROVIDER receives are "suppressed"; the exact figures are asserted on the cards the USER receives, which come
 * from the same query. "suppression with real data" adds people to show what passes through at k.
 *
 * Clock: 2026-12-02 19:00 in Asia/Kolkata (company A's zone), after the 18:00 work end, so "no check-in" is ABSENT.
 */

const A = id();
const B = id();
const NOW = new Date('2026-12-02T13:30:00.000Z');
let admin: pg.Client;
let disconnect: () => Promise<void>;
let h: Harness;
let runner: ToolRunner;
let tenantRunner: TenantRunner;
let makeApp: (config?: Record<string, unknown>) => any;
const provider = createFakeProvider();
const NAMES = ['saanvi', 'harper', 'mateo', 'esha', 'eli', 'otto', 'gwen', 'hana', 'ezra'];

beforeAll(async () => {
  admin = await connect('TEST_DIRECT_URL');
  process.env.DATABASE_URL = testUrl('TEST_DATABASE_URL');
  const { getPrisma, disconnectDatabase } = await import('../../../database/client');
  disconnect = disconnectDatabase;
  expect(((await getPrisma().$queryRawUnsafe('select current_database() as db')) as { db: string }[])[0]?.db).toBe(TEST_DB);
  const { createTenantRunner } = await import('../../../database/tenant');
  const { createToolRunner } = await import('./tool-runner');
  const { createApp } = await import('../../../app');
  const { DevAuthProvider } = await import('../../../integrations/central-auth/dev.provider');
  tenantRunner = createTenantRunner(getPrisma());
  runner = createToolRunner({ run: tenantRunner, now: () => NOW, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
  makeApp = (config = {}) =>
    createApp({ authProvider: new DevAuthProvider(A), clock: () => NOW, aiProvider: provider, aiConfig: { enabled: true, hrToolsEnabled: true, dailyUserLimit: 100, dailyCompanyLimit: 1000, ratePerMinute: 1000, ...config } });
  h = new Harness(admin, A, B);
  h.app = makeApp();
});
afterAll(async () => {
  await disconnect?.();
  await admin?.end();
});

const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
const people = () => h.people;

beforeEach(async () => {
  await h.reset();
  provider.queue.length = 0;
  provider.calls.length = 0;
  const eng = id();
  const sales = id();
  const bDept = id();
  await q(`INSERT INTO hr.departments (id,"companyId",name,"updatedAt") VALUES ($1,$2,'Engineering',now()),($3,$2,'Sales',now()),($4,$5,'Engineering',now())`, [eng, A, sales, bDept, B]);
  await h.seedPerson(A, 'saanvi', 'SUPER_ADMIN');
  await h.seedPerson(A, 'harper', 'HR_ADMIN', 'saanvi');
  await h.seedPerson(A, 'mateo', 'MANAGER', 'saanvi', { departmentId: eng });
  await h.seedPerson(A, 'esha', 'EMPLOYEE', 'mateo', { departmentId: eng });
  await h.seedPerson(A, 'eli', 'EMPLOYEE', 'mateo', { departmentId: sales });
  await h.seedPerson(A, 'otto', 'EMPLOYEE', 'harper', { departmentId: sales }); // not in mateo's team
  await h.seedPerson(A, 'gwen', 'EMPLOYEE', 'harper', { status: 'INACTIVE' });
  await h.seedPerson(B, 'hana', 'HR_ADMIN', undefined, { departmentId: bDept });
  await h.seedPerson(B, 'ezra', 'EMPLOYEE', 'hana', { departmentId: bDept });
  const P = people();
  await q(`UPDATE hr.employees SET "joiningDate" = DATE '2026-12-01' WHERE id = $1`, [P.eli!.emp]);
  await q(`UPDATE hr.employees SET "joiningDate" = DATE '2026-12-01' WHERE id = $1`, [P.ezra!.emp]);

  // Attendance on 2026-12-02 (UTC timestamps; 09:00 IST = 03:30Z).
  await q(`INSERT INTO hr.attendance_records (id,"companyId","employeeId",date,"checkInAt","checkOutAt","workedMinutes","updatedAt") VALUES ($1,$2,$3,DATE '2026-12-02',TIMESTAMP '2026-12-02 03:30',TIMESTAMP '2026-12-02 12:30',540,now())`, [id(), A, P.esha!.emp]);
  await q(`INSERT INTO hr.attendance_records (id,"companyId","employeeId",date,"checkInAt","updatedAt") VALUES ($1,$2,$3,DATE '2026-12-02',TIMESTAMP '2026-12-02 03:45',now())`, [id(), A, P.mateo!.emp]);
  await q(`INSERT INTO hr.attendance_records (id,"companyId","employeeId",date,"checkInAt","checkOutAt","workedMinutes","updatedAt") VALUES ($1,$2,$3,DATE '2026-12-02',TIMESTAMP '2026-12-02 03:30',TIMESTAMP '2026-12-02 12:30',540,now())`, [id(), B, P.ezra!.emp]);

  // Leave: one type per company; otto on approved leave today and tomorrow; pending requests routed to mateo.
  const casualA = id();
  const casualB = id();
  await q(`INSERT INTO hr.leave_types (id,"companyId",name,"annualAllocation","updatedAt") VALUES ($1,$2,'Casual',12,now()),($3,$4,'Casual',12,now())`, [casualA, A, casualB, B]);
  const leave = (company: string, emp: string, type: string, start: string, end: string, days: number, status: string, approver: string | null) =>
    q(`INSERT INTO hr.leave_requests (id,"companyId","employeeId","leaveTypeId","startDate","endDate",reason,days,status,"originalApproverUserId","updatedAt") VALUES ($1,$2,$3,$4,$5::date,$6::date,'r',$7,$8,$9,now())`, [id(), company, emp, type, start, end, days, status, approver]);
  await leave(A, P.otto!.emp, casualA, '2026-12-02', '2026-12-03', 2, 'APPROVED', P.harper!.user);
  await leave(A, P.esha!.emp, casualA, '2026-12-04', '2026-12-04', 1, 'PENDING', P.mateo!.user);
  await leave(A, P.eli!.emp, casualA, '2026-12-10', '2026-12-11', 2, 'PENDING', P.mateo!.user);
  await leave(B, P.ezra!.emp, casualB, '2026-12-03', '2026-12-03', 1, 'PENDING', P.hana!.user);
  await q(`INSERT INTO hr.leave_balances (id,"companyId","employeeId","leaveTypeId",year,allocated,adjusted,used,"pendingReserved","updatedAt") VALUES ($1,$2,$3,$4,2026,12,0,1,1,now())`, [id(), A, P.esha!.emp, casualA]);

  // Onboarding: eli has one completed and one overdue task.
  await q(`INSERT INTO hr.onboarding_tasks (id,"companyId","employeeId",title,"assigneeType",completed,"dueDate","updatedAt") VALUES ($1,$2,$3,'Laptop','HR',true,DATE '2026-11-28',now()),($4,$2,$3,'Read handbook','EMPLOYEE',false,DATE '2026-11-25',now())`, [id(), A, P.eli!.emp, id()]);
  await q(`INSERT INTO hr.onboarding_tasks (id,"companyId","employeeId",title,"assigneeType",completed,"dueDate","updatedAt") VALUES ($1,$2,$3,'B task','HR',false,DATE '2026-11-20',now())`, [id(), B, P.ezra!.emp]);
});

const S = 'suppressed';
const OTHER = 'Other groups';
/** A figure from the user-facing metrics card (exact, never suppressed). */
const metric = (out: { cards: any[] }, label: string) => out.cards.find((c) => c.kind === 'metrics')?.items.find((i: any) => i.label === label)?.value;
const tableOf = (out: { cards: any[] }) => out.cards.find((c) => c.kind === 'table');

const callerOf = (who: string, role: RoleKey, company = A): ToolCaller => ({ userId: people()[who]!.user, companyId: company, employeeId: people()[who]!.emp, permissions: permissionsForRole(role) });
async function call(who: string, role: RoleKey, tool: string, args: object = {}, company = A) {
  const out = await runner.execute(callerOf(who, role, company), { id: 'c', name: tool, arguments: JSON.stringify(args) });
  // The model never receives an employee name, whatever the tool or role.
  for (const n of NAMES) expect(out.content.toLowerCase(), `${tool} result for ${who} leaks a name`).not.toContain(n);
  return { ...out, model: JSON.parse(out.content), names: out.cards.flatMap((c: any) => (c.kind === 'table' ? c.rows.map((r: any) => String(r.name ?? '')) : [])) };
}

describe('scope per role (company / team / self) with real data', () => {
  it('get_employee_statistics: HR sees the company, a manager only their team, an employee is refused', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_employee_statistics');
    expect(hr.model).toMatchObject({ scope: 'company', currentEmployees: 6, currentByStatus: { ACTIVE: 6, ONBOARDING: 0, ON_LEAVE: 0, ON_NOTICE: 0 }, inactiveOrTerminated: S, privacy: { minGroupSize: 5 } });
    expect([metric(hr, 'Expected at work'), metric(hr, 'Inactive / terminated')]).toEqual([6, 1]);
    const mgr = await call('mateo', 'MANAGER', 'get_employee_statistics');
    // A team of 2 is described only by its size.
    expect(mgr.model).toMatchObject({ scope: 'team', currentEmployees: 2, currentByStatus: { ACTIVE: S, ONBOARDING: S, ON_LEAVE: S, ON_NOTICE: S } });
    expect(metric(mgr, 'Expected at work')).toBe(2);
    const emp = await call('esha', 'EMPLOYEE', 'get_employee_statistics');
    expect(emp.outcome).toBe('not_permitted');
    const otherCo = await call('hana', 'HR_ADMIN', 'get_employee_statistics', {}, B);
    expect(otherCo.model).toMatchObject({ scope: 'company', currentEmployees: 2 });
  });

  it('get_absent_employees: counts match the attendance policy; names only in the card, only within scope', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_absent_employees');
    // Provider: present 2 / absent 3 / on leave 1 are all small, so all hidden; departments merged and hidden.
    expect(hr.model).toMatchObject({ date: '2026-12-02', nonWorkingDay: null, expectedAtWork: 6, present: S, absent: S, notCheckedInYet: 0, onLeave: S, missingCheckout: S, absentByDepartment: { [OTHER]: S } });
    expect(hr.content).not.toMatch(/Sales/);
    // User: the exact figures from the same query.
    expect([metric(hr, 'Present'), metric(hr, 'Absent'), metric(hr, 'On leave'), metric(hr, 'Not checked in yet')]).toEqual([2, 3, 1, 0]);
    expect(hr.names.sort()).toEqual(['eli ELI', 'harper HARPER', 'otto OTTO', 'saanvi SAANVI']);
    expect(hr.source).toMatchObject({ kind: 'get_absent_employees', scope: 'company', period: '2026-12-02' });
    const mgr = await call('mateo', 'MANAGER', 'get_absent_employees');
    expect(mgr.model).toMatchObject({ scope: 'team', expectedAtWork: 2, present: S, absent: S, notCheckedInYet: S, onLeave: S, absentByDepartment: S });
    expect([metric(mgr, 'Present'), metric(mgr, 'Absent'), metric(mgr, 'On leave')]).toEqual([1, 1, 0]);
    expect(mgr.names).toEqual(['eli ELI']); // never otto (another manager's report) or company B
    expect((await call('esha', 'EMPLOYEE', 'get_absent_employees')).outcome).toBe('not_permitted');
  });

  it('get_attendance_summary: company, team and self totals for today', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_attendance_summary', { period: 'today' });
    expect(hr.model).toMatchObject({ scope: 'company', employeesCovered: 6, presentDays: S, absentDays: S, onLeaveDays: S, missingCheckouts: S, hoursWorked: 9, pendingCorrections: 0 });
    expect([metric(hr, 'Present days'), metric(hr, 'Absent days'), metric(hr, 'On-leave days'), metric(hr, 'Missing check-outs'), metric(hr, 'Hours worked')]).toEqual([2, 3, 1, 1, 9]);
    const mgr = await call('mateo', 'MANAGER', 'get_attendance_summary', { period: 'today' });
    expect(mgr.model).toMatchObject({ scope: 'team', employeesCovered: 2, presentDays: S, absentDays: S, hoursWorked: S });
    expect([metric(mgr, 'Present days'), metric(mgr, 'Absent days')]).toEqual([1, 1]);
    // The caller's own figures are not suppressed: they describe nobody but the person asking.
    expect((await call('esha', 'EMPLOYEE', 'get_attendance_summary', { period: 'today' })).model).toMatchObject({ scope: 'self', employeesCovered: 1, presentDays: 1, absentDays: 0, hoursWorked: 9 });
    const month = await call('esha', 'EMPLOYEE', 'get_attendance_summary', { period: 'this_month' });
    expect(month.model).toMatchObject({ period: '2026-12-01 to 2026-12-31', countedThrough: '2026-12-02' });
  });

  it('get_pending_leave_requests: approvers see their queue (never their own), employees their own requests', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_pending_leave_requests');
    expect(hr.model).toMatchObject({ scope: 'company', pendingRequests: S, totalDays: S, byLeaveType: S, oldestWaitingDays: S });
    expect(hr.names.sort()).toEqual(['eli ELI', 'esha ESHA']);
    expect(tableOf(hr)).toMatchObject({ total: 2, rows: expect.arrayContaining([expect.objectContaining({ leaveType: 'Casual', days: 1 }), expect.objectContaining({ leaveType: 'Casual', days: 2 })]) });
    const mgr = await call('mateo', 'MANAGER', 'get_pending_leave_requests');
    expect(mgr.model).toMatchObject({ scope: 'team', pendingRequests: S });
    expect(tableOf(mgr).total).toBe(2);
    const emp = await call('esha', 'EMPLOYEE', 'get_pending_leave_requests');
    expect(emp.model).toMatchObject({ scope: 'self', pendingRequests: 1, totalDays: 1 });
    expect(emp.names).toEqual(['esha ESHA']);
    const b = await call('hana', 'HR_ADMIN', 'get_pending_leave_requests', {}, B);
    expect(b.model).toMatchObject({ pendingRequests: S });
    expect(b.names).toEqual(['ezra EZRA']);
  });

  it('get_leave_balance: only ever the caller’s own balance, computed by the leave rules', async () => {
    const emp = await call('esha', 'EMPLOYEE', 'get_leave_balance');
    expect(emp.model).toEqual({ scope: 'self', year: 2026, balances: [{ leaveType: 'Casual', allocated: 12, adjusted: 0, used: 1, pending: 1, available: 10 }], generatedAt: NOW.toISOString() });
    // HR asking gets HR's own balance (the type's allocation, no balance row), not anyone else's.
    expect((await call('harper', 'HR_ADMIN', 'get_leave_balance')).model.balances).toEqual([{ leaveType: 'Casual', allocated: 12, adjusted: 0, used: 0, pending: 0, available: 12 }]);
  });

  it('get_leave_calendar: this week, within scope', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_leave_calendar', { period: 'this_week' });
    expect(hr.model).toMatchObject({ scope: 'company', period: '2026-11-30 to 2026-12-06', requests: S, approved: S, pending: S, peopleOnApprovedLeave: S, byLeaveType: S });
    expect(tableOf(hr)).toMatchObject({ total: 2 });
    expect(tableOf(hr).rows.map((r: any) => r.status).sort()).toEqual(['Approved', 'Pending']);
    const mgr = await call('mateo', 'MANAGER', 'get_leave_calendar', { period: 'this_week' });
    expect(mgr.model).toMatchObject({ scope: 'team', requests: S, approved: S, pending: S });
    expect(tableOf(mgr).rows).toEqual([expect.objectContaining({ name: 'esha ESHA', status: 'Pending' })]);
    expect(mgr.names).toEqual(['esha ESHA']);
    expect((await call('eli', 'EMPLOYEE', 'get_leave_calendar', { period: 'next_week' })).model).toMatchObject({ scope: 'self', requests: 1 });
  });

  it('get_onboarding_progress: HR sees every checklist, an employee their own, a manager is refused', async () => {
    const hr = await call('harper', 'HR_ADMIN', 'get_onboarding_progress', { filter: 'overdue' });
    expect(hr.model).toMatchObject({ scope: 'company', employees: 1, notStarted: S, inProgress: S, completed: S, employeesWithOverdueTasks: S, overdueTasks: S, averageCompletionPercent: S, matchingFilter: S });
    expect(hr.names).toEqual(['eli ELI']);
    expect(tableOf(hr).rows).toEqual([expect.objectContaining({ status: 'in progress', percent: 50, overdue: 1 })]);
    expect((await call('eli', 'EMPLOYEE', 'get_onboarding_progress')).model).toMatchObject({ scope: 'self', employees: 1, overdueTasks: 1 });
    expect((await call('esha', 'EMPLOYEE', 'get_onboarding_progress')).model).toMatchObject({ scope: 'self', employees: 1, notStarted: 1, overdueTasks: 0 });
    expect((await call('mateo', 'MANAGER', 'get_onboarding_progress')).outcome).toBe('not_permitted');
  });

  it('get_department_statistics and get_monthly_hr_summary', async () => {
    // Departments of 2 are not named to the provider: merged into one group of 6 (>= k, so its size is shown).
    const depts = await call('harper', 'HR_ADMIN', 'get_department_statistics');
    expect(depts.model).toMatchObject({ departments: [{ department: OTHER, headcount: 6 }], total: 6 });
    expect(depts.content).not.toMatch(/Engineering|Sales/);
    expect(tableOf(depts).rows).toEqual([
      { department: 'Engineering', headcount: 2 },
      { department: 'No department', headcount: 2 },
      { department: 'Sales', headcount: 2 },
    ]);
    const mgrDepts = await call('mateo', 'MANAGER', 'get_department_statistics');
    expect(mgrDepts.model.departments).toEqual([{ department: OTHER, headcount: S }]);
    expect(tableOf(mgrDepts).rows).toEqual([
      { department: 'Engineering', headcount: 1 },
      { department: 'Sales', headcount: 1 },
    ]);
    const month = await call('harper', 'HR_ADMIN', 'get_monthly_hr_summary', {});
    expect(month.model).toMatchObject({ scope: 'company', period: '2026-12-01 to 2026-12-31', joiners: 1, joinersByDepartment: { [OTHER]: S }, leavers: 0, approvedLeaveRequestsStarting: S, approvedLeaveDays: S, pendingNow: { leaveApprovals: S, attendanceCorrections: 0 } });
    expect([metric(month, 'Joiners'), metric(month, 'Leavers'), metric(month, 'Approved leave days'), metric(month, 'Leave approvals pending')]).toEqual([1, 0, 2, 2]);
    expect(month.names).toEqual(['eli ELI']);
    expect((await call('harper', 'HR_ADMIN', 'get_monthly_hr_summary', { month: '2023-01' })).model.error).toBe('month_out_of_range');
    expect((await call('esha', 'EMPLOYEE', 'get_monthly_hr_summary')).outcome).toBe('not_permitted');
  });

  it('get_employee_directory: limited fields, own company only', async () => {
    const found = await call('esha', 'EMPLOYEE', 'get_employee_directory', { query: 'esha' });
    expect(found.model).toMatchObject({ matches: 1 });
    expect(found.cards[0]).toMatchObject({ columns: [{ key: 'name' }, { key: 'title' }, { key: 'department' }] });
    expect((await call('esha', 'EMPLOYEE', 'get_employee_directory', { query: 'ezra' })).model.matches).toBe(0); // company B
    expect((await call('esha', 'EMPLOYEE', 'get_employee_directory', { department: 'Sales' })).model.matches).toBe(2);
    expect((await call('esha', 'EMPLOYEE', 'get_employee_directory', { query: '%' })).model.matches).toBe(0); // wildcard is literal
  });
});

describe('small-group suppression with real data (k = 5)', () => {
  it('large groups pass through, small ones are hidden or merged, and a hidden value cannot be derived from the total', async () => {
    const dept = async (name: string) => (await q(`SELECT id FROM hr.departments WHERE "companyId" = $1 AND name = $2`, [A, name])).rows[0].id as string;
    const eng = await dept('Engineering');
    const sales = await dept('Sales');
    for (let i = 1; i <= 8; i++) await h.seedPerson(A, `eng${i}`, 'EMPLOYEE', 'harper', { departmentId: eng });
    for (let i = 1; i <= 5; i++) await h.seedPerson(A, `sal${i}`, 'EMPLOYEE', 'harper', { departmentId: sales });
    for (let i = 1; i <= 6; i++)
      await q(`INSERT INTO hr.attendance_records (id,"companyId","employeeId",date,"checkInAt","checkOutAt","workedMinutes","updatedAt") VALUES ($1,$2,$3,DATE '2026-12-02',TIMESTAMP '2026-12-02 03:30',TIMESTAMP '2026-12-02 12:30',540,now())`, [id(), A, people()[`eng${i}`]!.emp]);

    // Departments: Engineering 10, Sales 7, No department 2 -> "No department" (2) is small; Sales is hidden with it
    // (secondary suppression) so it cannot be found as total - Engineering - Sales.
    const depts = await call('harper', 'HR_ADMIN', 'get_department_statistics');
    expect(depts.model).toMatchObject({ departments: [{ department: 'Engineering', headcount: 10 }, { department: OTHER, headcount: 9 }], total: 19 });
    expect(depts.content).not.toMatch(/Sales|No department/);

    // Today: present 8, absent 10, on leave 1 -> on leave (1) is small; present (8) is hidden with it, absent stays.
    const today = await call('harper', 'HR_ADMIN', 'get_absent_employees');
    expect(today.model).toMatchObject({ expectedAtWork: 19, present: S, absent: 10, notCheckedInYet: 0, onLeave: S });
    expect([metric(today, 'Present'), metric(today, 'Absent'), metric(today, 'On leave')]).toEqual([8, 10, 1]);
    // Absent by department: Sales 6, Engineering 2, No department 2 -> all merged into one group of 10, no names.
    expect(today.model.absentByDepartment).toEqual({ [OTHER]: 10 });
    expect(today.content).not.toMatch(/Engineering|Sales|No department/);

    // Headcount by status: 19 active -> shown in full; 1 inactive -> suppressed.
    expect((await call('harper', 'HR_ADMIN', 'get_employee_statistics')).model).toMatchObject({ currentEmployees: 19, currentByStatus: { ACTIVE: 19 }, inactiveOrTerminated: S });
  });

  it('the threshold is server configuration: a lower k shows more, and nothing the model sends can change it', async () => {
    const { createToolRunner } = await import('./tool-runner');
    const k2 = createToolRunner({ run: tenantRunner, now: () => NOW, minGroupSize: 2, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    const out = JSON.parse((await k2.execute(callerOf('harper', 'HR_ADMIN'), { id: 'c', name: 'get_absent_employees', arguments: '{}' })).content);
    // k = 2: absent (3) is now shown; on leave (1) is hidden and takes present (2) with it; Sales (1) + No department (2)
    // merge into one group of 3.
    expect(out).toMatchObject({ present: S, absent: 3, notCheckedInYet: 0, onLeave: S, absentByDepartment: { [OTHER]: 3 } });
    expect((await call('harper', 'HR_ADMIN', 'get_absent_employees', { minGroupSize: 1 })).outcome).toBe('invalid_arguments');
  });
});

describe('figures cover the whole result, not only the rows listed in a card', () => {
  it('leave calendar and approval queue count every request (60 more than a card can list)', async () => {
    const sales = (await q(`SELECT id FROM hr.departments WHERE "companyId" = $1 AND name = 'Sales'`, [A])).rows[0].id;
    const casual = (await q(`SELECT id FROM hr.leave_types WHERE "companyId" = $1`, [A])).rows[0].id;
    const bulk = (await q(`INSERT INTO hr.employees (id,"companyId","employeeNumber","firstName","lastName",status,"departmentId","updatedAt") SELECT gen_random_uuid()::text, $1, 'BULK-' || g, 'bulk' || g, 'BULK', 'ACTIVE', $2, now() FROM generate_series(1, 60) g RETURNING id`, [A, sales])).rows.map((r: any) => r.id as string);
    // 54 approved and 6 pending one-day requests on Tuesday 2026-12-01 (one per person: overlaps are refused).
    await q(
      `INSERT INTO hr.leave_requests (id,"companyId","employeeId","leaveTypeId","startDate","endDate",reason,days,status,"updatedAt") SELECT gen_random_uuid()::text, $1, e, $2, DATE '2026-12-01', DATE '2026-12-01', 'r', 1, CASE WHEN n <= 54 THEN 'APPROVED'::hr."LeaveRequestStatus" ELSE 'PENDING'::hr."LeaveRequestStatus" END, now() FROM unnest($3::text[]) WITH ORDINALITY AS t(e, n)`,
      [A, casual, bulk],
    );
    const week = await call('harper', 'HR_ADMIN', 'get_leave_calendar', { period: 'this_week' });
    // Seed: otto approved, esha pending; plus the 60 above.
    expect(week.model).toMatchObject({ requests: 62, approved: 55, pending: 7, peopleOnApprovedLeave: 55, byLeaveType: { Casual: 62 }, listedToUser: 50 });
    expect(tableOf(week)).toMatchObject({ total: 62, truncated: true });
    expect(tableOf(week).rows).toHaveLength(50);
    const queue = await call('harper', 'HR_ADMIN', 'get_pending_leave_requests');
    expect(queue.model).toMatchObject({ pendingRequests: 8, byLeaveType: { Casual: 8 } }); // esha, eli and the 6 above
  });
});

describe('the model cannot widen access', () => {
  it('arguments cannot carry identity or another company', async () => {
    const out = await call('esha', 'EMPLOYEE', 'get_leave_balance', { employeeId: people().otto!.emp });
    expect(out.outcome).toBe('invalid_arguments');
  });

  it('the tool transaction is READ ONLY in PostgreSQL itself (not only in the facade)', async () => {
    const err = await tenantRunner({ companyId: A }, async (db, tx) => {
      await tx.$executeRaw`SET LOCAL transaction_read_only = on`;
      return db.department.create({ data: { name: 'Injected' } }).then(() => null, (e: unknown) => e);
    });
    expect(String((err as any)?.message ?? err)).toMatch(/read-only transaction/i);
    expect((await q(`SELECT count(*)::int n FROM hr.departments WHERE name = 'Injected'`)).rows[0].n).toBe(0);
  });
});

describe('chat end to end with the real tools (fake provider)', () => {
  it('answers from live data with sources and cards; the provider sees aggregates only', async () => {
    await h.login('mateo');
    const version = aiNoticeVersion({ processorKey: 'groq', retentionDays: null, hrData: true });
    expect((await h.api('mateo', 'post', '/ai/notice', { version })).status).toBe(200);
    provider.queue.push({ content: '', toolCalls: [{ id: 't1', name: 'get_absent_employees', arguments: '{}' }] }, 'One person in your team is absent today.');
    const res = await h.api('mateo', 'post', '/ai/chat', { message: 'Who is absent today?' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { data } = aiChatResponseSchema.parse(res.body);
    expect(data).toMatchObject({ type: 'hr_insight', sources: [expect.objectContaining({ kind: 'get_absent_employees', scope: 'team' })] });
    expect(data.message.cards?.find((c) => c.kind === 'table')).toMatchObject({ rows: [{ name: 'eli ELI', department: 'Sales', status: 'Absent' }] });
    const sent = JSON.stringify(provider.calls).toLowerCase();
    // A team of 2: the provider learns only its size, not who or how many are absent.
    const toolTurn = provider.calls[1]!.messages.find((m: any) => m.role === 'tool') as any;
    expect(JSON.parse(toolTurn.content)).toMatchObject({ expectedAtWork: 2, absent: S, present: S });
    for (const n of NAMES) expect(sent).not.toContain(n);
    expect(sent).not.toContain('@example.com');
    // Two provider calls (tool request, then answer) are ONE request against the allowance: one usage row with the
    // tokens of both calls, and no reservation left behind.
    const usage = (await q(`SELECT status, "inputTokens", "outputTokens" FROM hr.ai_usage_logs WHERE "userId" = $1`, [people().mateo!.user])).rows;
    expect(provider.calls).toHaveLength(2);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toEqual({ status: 'SUCCESS', inputTokens: 22, outputTokens: 14 }); // 11 + 11 and 7 + 7 from the fake provider
    expect((await q(`SELECT count(*)::int n FROM hr.ai_usage_reservations`)).rows[0].n).toBe(0);
    // Stored with the answer, readable by the owner only.
    const stored = (await q(`SELECT metadata FROM hr.ai_messages WHERE role = 'ASSISTANT'`)).rows;
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored[0].metadata)).toContain('eli ELI');
  });
});
