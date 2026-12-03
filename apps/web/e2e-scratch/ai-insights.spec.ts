import { expect, test } from '@playwright/test';
import { resetDb, signIn, sql } from './support';

const FAKE_AI = `http://127.0.0.1:${process.env.E2E_FAKE_AI_PORT ?? 4427}`;
const PEOPLE_A = ['Sasha Admin', 'Hana Admin', 'Mia Manager', 'Ravi Reddy', 'Pia Peer'];

test.describe('AI Insights (/dashboard/ai-insights)', () => {
  test.beforeEach(async () => {
    resetDb();
    await fetch(`${FAKE_AI}/requests`, { method: 'DELETE' });
  });

  test('HR sees company overview, suppressed small groups, observations, and can rephrase with AI after notice', async ({ page }) => {
    // Seed 5 pending leave requests older than 7 days so deterministic observations trigger
    const empRows = sql<{ id: string; companyId: string }>(
      `select e.id, e."companyId" from hr.employees e join hr.companies c on c.id = e."companyId" where c.name = 'Acme' limit 5`,
    );
    const leaveTypes = sql<{ id: string }>(
      `select id from hr.leave_types where "companyId" = '${empRows[0]!.companyId}' limit 1`,
    );
    for (const row of empRows) {
      sql(
        `insert into hr.leave_requests (id,"companyId","employeeId","leaveTypeId","startDate","endDate",reason,days,status,"createdAt","updatedAt") values (gen_random_uuid(),'${row.companyId}','${row.id}','${leaveTypes[0]!.id}', current_date + 5, current_date + 5, 'r', 1, 'PENDING', now() - interval '10 days', now())`,
      );
    }

    await signIn(page, 'admin');
    await page.goto('/dashboard/ai-insights');

    await expect(page.getByRole('heading', { name: 'AI Insights' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Workforce overview' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Attendance analytics' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Leave analytics' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Onboarding analytics' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Key observations' })).toBeVisible();

    // Small groups (< k=5) are hidden
    await expect(page.getByText('Hidden (small group)').first()).toBeVisible();

    // Switch observation period to last_4_weeks
    await page.getByLabel('Observation period').selectOption('last_4_weeks');
    await expect(page.getByText(/waiting more than 7 days/i)).toBeVisible();

    // Click Rephrase with AI -> triggers notice -> accept -> AI worded badge
    await page.getByRole('button', { name: /Rephrase with AI/i }).click();
    await expect(page.getByText('Before you use the AI assistant')).toBeVisible();
    await page.getByRole('button', { name: /I understand, continue/i }).click();

    await expect(page.getByText('AI worded').first()).toBeVisible();

    // Verify no employee names were sent to the fake AI provider
    const reqs = (await (await fetch(`${FAKE_AI}/requests`)).json()) as unknown[];
    const wire = JSON.stringify(reqs);
    for (const name of PEOPLE_A) {
      expect(wire).not.toContain(name);
    }
  });

  test('Employee sees self attendance/leave/onboarding only and never sees workforce overview or observations', async ({ page }) => {
    await signIn(page, 'employee');
    await page.goto('/dashboard/ai-insights');

    await expect(page.getByRole('heading', { name: 'AI Insights' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Attendance analytics' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Workforce overview' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Key observations' })).toHaveCount(0);
    await expect(page.getByText('Scope: self')).toBeVisible();
  });
});
