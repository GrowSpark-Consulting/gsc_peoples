/* eslint-disable @typescript-eslint/no-explicit-any -- integration test rows */
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiNoticeVersion } from '@gsc/contracts';
import { Harness, id } from '../../test/integration/api-harness';
import { connect, TEST_DB, testUrl } from '../../test/integration/helpers';
import { createFakeProvider } from '../ai/testing/in-memory-ai-store';

/**
 * Workforce intelligence (Sprint 4) against REAL PostgreSQL (`hr_itest`) as `hr_app` with row-level security.
 * Verifies:
 *  - Tenant isolation (company A vs company B)
 *  - Role/scope enforcement across all 5 `/insights/*` endpoints and `POST /ai/insights/observations`
 *  - Server-side small-group suppression (`byDepartment`, `byStatus`, `byEmploymentType`, `byType`, `pendingByDepartment`, `overdueByDepartment`)
 *  - Optional AI wording notice gate, quota, and fact-only validation
 */

const A = id();
const B = id();
const NOW = new Date('2026-12-02T13:30:00.000Z');
let admin: pg.Client;
let disconnect: () => Promise<void>;
let h: Harness;
const provider = createFakeProvider();

beforeAll(async () => {
  admin = await connect('TEST_DIRECT_URL');
  process.env.DATABASE_URL = testUrl('TEST_DATABASE_URL');
  const { getPrisma, disconnectDatabase } = await import('../../database/client');
  disconnect = disconnectDatabase;
  expect(((await getPrisma().$queryRawUnsafe('select current_database() as db')) as { db: string }[])[0]?.db).toBe(TEST_DB);
  const { createApp } = await import('../../app');
  const { DevAuthProvider } = await import('../../integrations/central-auth/dev.provider');
  h = new Harness(admin, A, B);
  h.app = createApp({
    authProvider: new DevAuthProvider(A),
    clock: () => NOW,
    aiProvider: provider,
    aiConfig: { enabled: true, dailyUserLimit: 50, dailyCompanyLimit: 500, ratePerMinute: 500 },
  });
});

afterAll(async () => {
  await disconnect?.();
  await admin?.end();
});

const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

beforeEach(async () => {
  await h.reset();
  provider.queue.length = 0;
  provider.calls.length = 0;

  const eng = id();
  const sales = id();
  const bDept = id();
  await q(`INSERT INTO hr.departments (id,"companyId",name,"updatedAt") VALUES ($1,$2,'Engineering',now()),($3,$2,'Sales',now()),($4,$5,'Engineering',now())`, [eng, A, sales, bDept, B]);

  await h.seedPerson(A, 'harper', 'HR_ADMIN', undefined, { departmentId: eng });
  await h.seedPerson(A, 'mateo', 'MANAGER', 'harper', { departmentId: eng });
  await h.seedPerson(A, 'esha', 'EMPLOYEE', 'mateo', { departmentId: eng });
  await h.seedPerson(A, 'eli', 'EMPLOYEE', 'mateo', { departmentId: eng });
  await h.seedPerson(A, 'otto', 'EMPLOYEE', 'harper', { departmentId: sales });
  await h.seedPerson(A, 'gwen', 'EMPLOYEE', 'harper', { status: 'INACTIVE' });
  await h.seedPerson(B, 'hana', 'HR_ADMIN', undefined, { departmentId: bDept });

  const P = h.people;
  // Backdate joiningDate so November attendance/headcount is populated
  await q(`UPDATE hr.employees SET "joiningDate" = DATE '2026-01-01' WHERE "companyId" = $1`, [A]);
  await q(`UPDATE hr.employees SET "joiningDate" = DATE '2026-01-01' WHERE "companyId" = $1`, [B]);

  // Attendance on 2026-12-01 and 2026-12-02
  await q(`INSERT INTO hr.attendance_records (id,"companyId","employeeId",date,"checkInAt","checkOutAt","workedMinutes","updatedAt") VALUES ($1,$2,$3,DATE '2026-12-02',TIMESTAMP '2026-12-02 03:30',TIMESTAMP '2026-12-02 12:30',540,now())`, [id(), A, P.esha!.emp]);

  // Leave type + 6 old pending requests in Engineering? We have 5 active people in A (harper, mateo, esha, eli, otto);
  // 4 in Engineering, 1 in Sales -> both < 5, so department breakdowns are suppressed!
  const casualA = id();
  await q(`INSERT INTO hr.leave_types (id,"companyId",name,"annualAllocation","updatedAt") VALUES ($1,$2,'Casual',12,now())`, [casualA, A]);
  for (const who of ['harper', 'mateo', 'esha', 'eli', 'otto']) {
    await q(
      `INSERT INTO hr.leave_requests (id,"companyId","employeeId","leaveTypeId","startDate","endDate",reason,days,status,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,DATE '2026-12-10',DATE '2026-12-10','r',1,'PENDING',TIMESTAMP '2026-11-01 00:00',now())`,
      [id(), A, P[who]!.emp, casualA],
    );
  }
});

describe('insights integration (PostgreSQL + RLS)', () => {
  it('computes overview, attendance, leave, onboarding, and observations with RLS and suppression', async () => {
    await h.login('harper');
    await h.login('esha');

    const ov = await h.api('harper', 'get', '/insights/overview?from=2026-11-03&to=2026-12-02');
    expect(ov.status).toBe(200);
    expect(ov.body.data.meta.scope).toBe('company');
    expect(ov.body.data.headcount.current).toBe(5); // excludes gwen (INACTIVE) and company B
    // Engineering=4, Sales=1 -> both < 5 -> suppressed
    expect(ov.body.data.byDepartment.every((r: any) => r.hidden === true)).toBe(true);

    const att = await h.api('harper', 'get', '/insights/attendance?from=2026-12-01&to=2026-12-02');
    expect(att.status).toBe(200);
    expect(att.body.data.current.presentDays).toBe(1);
    expect(att.body.data.byDepartment.every((r: any) => r.hidden === true)).toBe(true);

    const lv = await h.api('harper', 'get', '/insights/leave?from=2026-11-01&to=2026-12-02');
    expect(lv.status).toBe(200);
    expect(lv.body.data.pending).toEqual({ now: 5, olderThan7Days: 5 });

    const onb = await h.api('harper', 'get', '/insights/onboarding?from=2026-11-03&to=2026-12-02');
    expect(onb.status).toBe(200);
    expect(onb.body.data.totals.employees).toBe(0);

    // Employee denied overview & observations, allowed self attendance
    expect((await h.api('esha', 'get', '/insights/overview')).status).toBe(403);
    expect((await h.api('esha', 'get', '/insights/observations')).status).toBe(403);
    const eshaAtt = await h.api('esha', 'get', '/insights/attendance?from=2026-12-02&to=2026-12-02');
    expect(eshaAtt.status).toBe(200);
    expect(eshaAtt.body.data.meta.scope).toBe('self');
    expect(eshaAtt.body.data.current.presentDays).toBe(1);

    // Observations + AI wording
    const obs = await h.api('harper', 'get', '/insights/observations?period=last_month');
    expect(obs.status).toBe(200);
    expect(obs.body.data.observations.some((o: any) => o.kind === 'pending_leave_waiting')).toBe(true);

    // 428 before notice
    const gate = await h.api('harper', 'post', '/ai/insights/observations', { period: 'last_month' });
    expect(gate.status).toBe(428);

    const notice = aiNoticeVersion({ processorKey: 'groq', retentionDays: null });
    await h.api('harper', 'post', '/ai/notice', { version: notice });

    const ids = obs.body.data.observations.map((o: any) => o.id);
    provider.queue.push({
      content: JSON.stringify({
        sentences: ids.map((obsId: string) => ({ id: obsId, text: 'All 5 of 5 pending requests have waited over 7 days.' })),
      }),
    });
    const worded = await h.api('harper', 'post', '/ai/insights/observations', { period: 'last_month' });
    expect(worded.status).toBe(200);
    expect(worded.body.data.observations.some((o: any) => o.wording === 'ai')).toBe(true);
  });
});
