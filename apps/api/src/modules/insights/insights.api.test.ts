/* eslint-disable @typescript-eslint/no-explicit-any -- supertest bodies and fake tenant db */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { aiNoticeVersion, permissionsForRole, type RoleKey } from '@gsc/contracts';
import { createApp } from '../../app';
import type { TenantDb, TenantRunner } from '../../database/tenant';
import type { CentralAuthProvider } from '../../integrations/central-auth';
import type { MembershipResolver } from '../../middleware/auth/resolve-tenant';
import { UnauthorizedError } from '../../shared/errors';
import { createFakeProvider, createInMemoryAiStore } from '../ai/testing/in-memory-ai-store';

const auth: CentralAuthProvider = {
  kind: 'development',
  verifyToken: (t) => {
    const [prefix, externalId, companyId] = t.split(':');
    if (prefix !== 't' || !externalId || !companyId) return Promise.reject(new UnauthorizedError('bad token'));
    return Promise.resolve({ externalId, companyId, email: `${externalId}@example.com` });
  },
  resolveAccess: () => Promise.resolve({ roles: [], permissions: [] }),
  syncUser: () => Promise.resolve(),
};

const MEMBERS: Record<string, { company: string; role: RoleKey }> = {
  hr: { company: 'A', role: 'HR_ADMIN' },
  mgr: { company: 'A', role: 'MANAGER' },
  emp: { company: 'A', role: 'EMPLOYEE' },
};

const resolveMembership: MembershipResolver = ({ externalId, companyId }) => {
  const m = MEMBERS[externalId];
  if (!m || m.company !== companyId) return Promise.resolve(null);
  return Promise.resolve({
    userId: `user-${externalId}`,
    membershipId: `m-${externalId}`,
    employeeId: `e-${externalId}`,
    roleKey: m.role,
    permissions: permissionsForRole(m.role),
  });
};

const NOTICE = aiNoticeVersion({ processorKey: 'groq', retentionDays: null });
const clock = new Date('2026-12-03T10:00:00.000Z');

const EMPLOYEES = Array.from({ length: 6 }, (_, i) => ({
  id: i === 0 ? 'e-emp' : `e-${i}`,
  firstName: `Person`,
  lastName: `${i}`,
  status: 'ACTIVE',
  employmentType: 'FULL_TIME',
  joiningDate: new Date('2025-01-01T00:00:00.000Z'),
  exitDate: null,
  createdAt: new Date('2025-01-01T00:00:00.000Z'),
  managerId: i === 0 ? 'e-mgr' : null,
  department: { name: 'Engineering' },
  onboardingTasks: [],
}));

function makeFakeTenantRunner(): TenantRunner {
  const db = {
    company: { findFirst: async () => ({ timezone: 'UTC', workingDays: [1, 2, 3, 4, 5], workEndTime: '18:00' }) },
    employee: {
      findMany: async ({ where }: any = {}) => {
        if (where?.id === 'e-emp') return [EMPLOYEES[0]];
        if (where?.managerId === 'e-mgr' || where?.id?.in) return [EMPLOYEES[0]];
        return EMPLOYEES;
      },
    },
    holiday: { findMany: async () => [] },
    attendanceRecord: { findMany: async () => [] },
    leaveRequest: {
      findMany: async ({ where }: any = {}) => {
        if (where?.status === 'PENDING') {
          return Array.from({ length: 6 }, (_, i) => ({
            employeeId: `e-${i}`,
            leaveType: { name: 'Annual' },
            startDate: new Date('2026-12-10T00:00:00.000Z'),
            endDate: new Date('2026-12-11T00:00:00.000Z'),
            dayType: 'FULL_DAY',
            status: 'PENDING',
            days: 2,
            createdAt: new Date('2026-11-10T00:00:00.000Z'),
            employee: { firstName: `SecretName${i}`, lastName: 'Doe', department: { name: 'Engineering' } },
          }));
        }
        return [];
      },
    },
    leaveBalance: { aggregate: async () => ({ _sum: { allocated: 100, adjusted: 0, used: 20 } }) },
  } as unknown as TenantDb;
  return (async (_ctx: any, fn: any) => fn(db)) as TenantRunner;
}

let store: ReturnType<typeof createInMemoryAiStore>;
let provider: ReturnType<typeof createFakeProvider>;
let app: ReturnType<typeof createApp>;

const as = (who: string) => `Bearer t:${who}:A`;

beforeEach(() => {
  store = createInMemoryAiStore();
  provider = createFakeProvider();
  app = createApp({
    authProvider: auth,
    resolveMembership,
    tenantRunner: makeFakeTenantRunner(),
    clock: () => clock,
    aiRepositories: store.repos,
    aiProvider: provider,
    aiConfig: { enabled: true, dailyUserLimit: 5, dailyCompanyLimit: 100, ratePerMinute: 100 },
  });
});

describe('insights API', () => {
  it('enforces section scopes for employee, manager, and hr', async () => {
    expect((await request(app).get('/api/v1/insights/overview').set('authorization', as('emp'))).status).toBe(403);
    expect((await request(app).get('/api/v1/insights/observations').set('authorization', as('emp'))).status).toBe(403);
    expect((await request(app).post('/api/v1/ai/insights/observations').set('authorization', as('emp')).send({ period: 'last_month' })).status).toBe(403);

    const empAtt = await request(app).get('/api/v1/insights/attendance').set('authorization', as('emp'));
    expect(empAtt.status).toBe(200);
    expect(empAtt.body.data.meta.scope).toBe('self');
    expect(empAtt.body.data.byDepartment).toEqual([]);

    const empOnb = await request(app).get('/api/v1/insights/onboarding').set('authorization', as('emp'));
    expect(empOnb.status).toBe(200);
    expect(empOnb.body.data.meta.scope).toBe('self');

    expect((await request(app).get('/api/v1/insights/onboarding').set('authorization', as('mgr'))).status).toBe(403);
    const mgrOver = await request(app).get('/api/v1/insights/overview').set('authorization', as('mgr'));
    expect(mgrOver.status).toBe(200);
    expect(mgrOver.body.data.meta.scope).toBe('team');

    const hrObs = await request(app).get('/api/v1/insights/observations?period=last_month').set('authorization', as('hr'));
    expect(hrObs.status).toBe(200);
    expect(hrObs.body.data.meta.scope).toBe('company');
    expect(hrObs.body.data.ai).toEqual({ status: 'not_requested', rejected: 0 });
    expect(hrObs.body.data.observations.some((o: any) => o.kind === 'pending_leave_waiting')).toBe(true);
  });

  it('validates date ranges against company today', async () => {
    const future = await request(app).get('/api/v1/insights/overview?to=2026-12-10').set('authorization', as('hr'));
    expect(future.status).toBe(400);

    const inverted = await request(app).get('/api/v1/insights/overview?from=2026-12-02&to=2026-12-01').set('authorization', as('hr'));
    expect(inverted.status).toBe(400);
  });

  it('enforces notice, quota, and fact-only validation on POST /api/v1/ai/insights/observations', async () => {
    const gate = await request(app).post('/api/v1/ai/insights/observations').set('authorization', as('hr')).send({ period: 'last_month' });
    expect(gate.status).toBe(428);

    store.acknowledge('A', 'user-hr', NOTICE);

    provider.queue.push({
      content: JSON.stringify({
        sentences: [
          { id: 'c1', text: 'Engineering holds 6 of 6 pending requests (100%).' },
          { id: 'c2', text: 'All 6 of 6 pending leave requests have been waiting over 7 days.' },
        ],
      }),
    });
    const ok = await request(app).post('/api/v1/ai/insights/observations').set('authorization', as('hr')).send({ period: 'last_month' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.ai.status).toBe('ok');
    expect(ok.body.data.observations[0].wording).toBe('ai');
    expect(JSON.stringify(provider.calls[0])).not.toContain('SecretName');

    provider.queue.push({
      content: JSON.stringify({
        sentences: [{ id: 'c1', text: 'Engineering has 999 pending requests because of holidays.' }],
      }),
    });
    const rejected = await request(app).post('/api/v1/ai/insights/observations').set('authorization', as('hr')).send({ period: 'last_month' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.ai.status).toBe('unavailable');
    expect(rejected.body.data.observations[0].wording).toBe('server');
  });
});
