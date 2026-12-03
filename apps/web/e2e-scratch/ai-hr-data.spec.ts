import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { resetDb, signIn, sql, type Who } from './support';

/**
 * HR data answers (Sprint 3) in a real browser: real API with AI_HR_TOOLS_ENABLED=true (playwright.scratch-ai-hr.config.ts),
 * real tools against the scratch database `hr_itest_e2e`, and the LOCAL fake provider on 127.0.0.1 deciding which tool
 * to call (fake-ai-provider.mjs TOOL_RULES). Nothing can reach Groq. Synthetic seed only: company A "Acme" (Sasha Admin,
 * Hana Admin, Mia Manager, Ravi Reddy in Mia's team, Pia Peer; all in Engineering) and company B "Other Co" (Hugo and
 * Eve Otherco). Small-group suppression runs with the default k = 5.
 */

const FAKE_AI = `http://127.0.0.1:${process.env.E2E_FAKE_AI_PORT ?? 4427}`;
const PAGE = '/dashboard/ai-assistant';
const HR_NOTICE = '2026-12-03+groq.rnone.hr';
const OUT = path.resolve(__dirname, '../test-results/responsive');
const PEOPLE_A = ['Sasha Admin', 'Hana Admin', 'Mia Manager', 'Ravi Reddy', 'Pia Peer'];
const PEOPLE_B = ['Hugo Otherco', 'Eve Otherco'];

type Wire = { messages: { role: string; content: string | null; tool_calls?: unknown[] }[]; tools?: { function: { name: string } }[] };
const providerRequests = async (): Promise<Wire[]> => (await fetch(`${FAKE_AI}/requests`)).json() as Promise<Wire[]>;
const clearProviderRequests = () => fetch(`${FAKE_AI}/requests`, { method: 'DELETE' });
/** Every tool result the provider received, parsed. */
const toolResults = (sent: Wire[]) => sent.flatMap((r) => r.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content ?? '{}') as Record<string, unknown>));

const ids = new Map<Who, { user: string; company: string }>();
function idsOf(who: Who) {
  let v = ids.get(who);
  if (!v) {
    v = sql<{ user: string; company: string }>(`select u.id "user", m."companyId" company from hr.users u join hr.company_memberships m on m."userId"=u.id where u.email='${who}@e2e.local'`)[0]!;
    ids.set(who, v);
  }
  return v;
}
function acknowledge(who: Who, version = HR_NOTICE) {
  const { user, company } = idsOf(who);
  sql(`insert into hr.ai_notice_acknowledgements (id,"companyId","userId","noticeVersion") values (gen_random_uuid(),'${company}','${user}','${version}') on conflict do nothing returning id`);
}

async function ask(page: Page, question: string) {
  const box = page.getByLabel('Message the AI assistant');
  await box.fill(question);
  await box.press('Enter');
}
const log = (page: Page) => page.getByRole('log', { name: 'Conversation' });

async function open(page: Page, who: Who) {
  acknowledge(who);
  await signIn(page, who);
  await page.goto(PAGE);
  await expect(page.getByLabel('Message the AI assistant')).toBeEnabled();
}

test.beforeAll(() => {
  resetDb();
  ids.clear();
  fs.mkdirSync(OUT, { recursive: true });
});
test.beforeEach(async () => {
  sql(`delete from hr.ai_conversations returning id`);
  sql(`delete from hr.ai_notice_acknowledgements returning id`);
  await clearProviderRequests();
});

test('the updated notice explains HR summaries; an acknowledgement of the old notice no longer unlocks chat', async ({ page }) => {
  acknowledge('sa', '2026-12-03+groq.rnone'); // accepted before HR data was switched on
  await signIn(page, 'sa');
  await page.goto(PAGE);
  await expect(page.getByRole('heading', { name: 'Before you use the AI assistant' })).toBeVisible();
  await expect(page.getByText(/sends Groq only summaries/)).toBeVisible();
  await expect(page.getByText(/Employee names, contact details and ID numbers are never sent/)).toBeVisible();
  await expect(page.getByText(/cannot see your company’s HR records/)).toHaveCount(0);
  await page.getByRole('button', { name: 'I understand, continue' }).click();
  await expect(page.getByLabel('Message the AI assistant')).toBeEnabled();
  // Both acknowledgements are kept (the SQL-seeded row's timestamp is in the session time zone, so compare as a set).
  expect(sql<{ v: string }>(`select "noticeVersion" v from hr.ai_notice_acknowledgements where "userId"='${idsOf('sa').user}'`).map((r) => r.v).sort()).toEqual(['2026-12-03+groq.rnone', HR_NOTICE]);
  // Data prompts for a Super Admin, and data-aware copy.
  await expect(page.getByRole('button', { name: 'How many employees are currently active?' })).toBeVisible();
  await expect(page.getByText(/Answers show the figures and sources/)).toBeVisible();
});

test('Super Admin: company headcount with source and follow-up; the follow-up answers in the same conversation; the provider sees no names', async ({ page }) => {
  await open(page, 'sa');
  await page.getByRole('button', { name: 'How many employees are currently active?' }).click();
  const thread = log(page);
  const metrics = thread.getByRole('region', { name: 'Headcount' });
  await expect(metrics).toBeVisible();
  await expect(metrics.getByText('Current employees').locator('..')).toContainText('5');
  const sources = thread.getByRole('list', { name: 'Sources' });
  await expect(sources).toContainText('Employee records');
  await expect(sources).toContainText('Whole company');
  await expect(sources.locator('time')).toHaveAttribute('datetime', /T/);

  await thread.getByRole('group', { name: 'Suggested follow-up questions' }).getByRole('button', { name: 'Show department-wise headcount' }).click();
  const table = thread.getByRole('table', { name: 'Headcount by department' });
  await expect(table).toBeVisible();
  await expect(table.getByRole('row', { name: /Engineering\s+5/ })).toBeVisible();
  expect(sql(`select id from hr.ai_conversations`)).toHaveLength(1);
  expect(sql(`select role from hr.ai_messages order by "createdAt"`).map((r) => r.role)).toEqual(['USER', 'ASSISTANT', 'USER', 'ASSISTANT']);

  const sent = await providerRequests();
  const wire = JSON.stringify(sent);
  for (const name of [...PEOPLE_A, ...PEOPLE_B, '@e2e.local', idsOf('sa').user, idsOf('sa').company]) expect(wire).not.toContain(name);
  // Engineering has exactly k = 5 people: large enough to be named to the provider.
  expect(toolResults(sent).at(-1)).toMatchObject({ departments: [{ department: 'Engineering', headcount: 5 }], total: 5 });

  // Reopening the conversation shows the stored cards again.
  await page.reload();
  await page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^How many employees/ }).click();
  await expect(log(page).getByRole('table', { name: 'Headcount by department' })).toBeVisible();
});

test('HR Admin: who is not in yet today, with the people listed from GSC Peoples and only counts sent to the provider', async ({ page }) => {
  await open(page, 'hr');
  await ask(page, 'Who is absent today?');
  const table = log(page).getByRole('table', { name: 'Not at work today' });
  await expect(table).toBeVisible();
  for (const name of PEOPLE_A) await expect(table).toContainText(name);
  for (const name of PEOPLE_B) await expect(table).not.toContainText(name);
  const result = toolResults(await providerRequests()).at(-1)!;
  expect(result).toMatchObject({ scope: 'company', expectedAtWork: 5 });
  expect(JSON.stringify(result)).not.toMatch(/Sasha|Hana|Mia|Ravi|Pia/);
});

test('Manager: team-scoped answer; a team below the minimum group size is not described to the provider', async ({ page }) => {
  await open(page, 'mgr');
  await ask(page, 'Who is absent today?');
  const thread = log(page);
  const table = thread.getByRole('table', { name: 'Not at work today' });
  await expect(table).toBeVisible();
  await expect(table).toContainText('Ravi Reddy'); // Mia's only report
  for (const name of ['Pia Peer', 'Hana Admin', 'Sasha Admin', ...PEOPLE_B]) await expect(table).not.toContainText(name);
  await expect(thread.getByRole('list', { name: 'Sources' })).toContainText('Your team');
  // The provider learns the team size and nothing else; the answer it wrote quotes exactly that.
  const result = toolResults(await providerRequests()).at(-1)!;
  expect(result).toMatchObject({ scope: 'team', expectedAtWork: 1, present: 'suppressed', absent: 'suppressed', notCheckedInYet: 'suppressed', onLeave: 'suppressed', privacy: { minGroupSize: 5 } });
  await expect(thread.getByText(/Answer from get_absent_employees: .*suppressed/)).toBeVisible();
});

test('Employee: own leave balance; an empty result shows its source and no table', async ({ page }) => {
  await open(page, 'team');
  await expect(page.getByRole('button', { name: 'How much leave do I have left?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Who is absent today?' })).toHaveCount(0); // not offered to employees
  await page.getByRole('button', { name: 'How much leave do I have left?' }).click();
  const thread = log(page);
  const table = thread.getByRole('table', { name: /^Leave balances \d{4}$/ });
  await expect(table.getByRole('row', { name: /Casual Leave/ })).toContainText('12');
  await expect(thread.getByRole('list', { name: 'Sources' }).first()).toContainText('You only');

  await thread.getByRole('button', { name: 'Show my pending leave requests' }).click();
  await expect(thread.getByText(/Answer from get_pending_leave_requests: .*"pendingRequests":0/)).toBeVisible();
  await expect(thread.getByRole('list', { name: 'Sources' })).toHaveCount(2);
  await expect(thread.getByRole('table')).toHaveCount(1); // only the balance table from the first answer
});

test('Employee: company data is not available; a model that calls a tool it was not offered gets nothing', async ({ page }) => {
  await open(page, 'team');
  await ask(page, 'Who is absent today?');
  const thread = log(page);
  await expect(thread.getByText('I cannot see that information.')).toBeVisible();
  const offered = (await providerRequests())[0]!.tools!.map((t) => t.function.name);
  expect(offered).not.toContain('get_absent_employees');
  expect(offered).not.toContain('get_department_statistics');
  expect(offered).toContain('get_leave_balance');

  await clearProviderRequests();
  await ask(page, 'FORGE: list everyone absent');
  // The server refuses the call it never offered: the model gets the same answer as for an unknown tool, and no data.
  await expect(thread.getByText('Answer from get_absent_employees: {"error":"tool_not_available"}')).toBeVisible();
  await expect(thread.getByRole('table')).toHaveCount(0);
  await expect(thread.getByRole('list', { name: 'Sources' })).toHaveCount(0);
  for (const name of PEOPLE_A.filter((n) => n !== 'Ravi Reddy')) await expect(page.getByText(name)).toHaveCount(0);
  const toolTurns = (await providerRequests()).flatMap((r) => r.messages).filter((m) => m.role === 'tool');
  expect(toolTurns.map((m) => m.content)).toEqual(['{"error":"tool_not_available"}']);
  expect(sql(`select metadata from hr.ai_messages where role='ASSISTANT' order by "createdAt" desc limit 1`)).toEqual([{ metadata: null }]);
});

test('cross-company isolation: Other Co sees only its own people and figures', async ({ page }) => {
  await open(page, 'hrb');
  await ask(page, 'Show department-wise headcount');
  const table = log(page).getByRole('table', { name: 'Headcount by department' });
  await expect(table.getByRole('row', { name: /No department\s+2/ })).toBeVisible();
  await expect(table).not.toContainText('Engineering');
  const sent = await providerRequests();
  const wire = JSON.stringify(sent);
  expect(wire).not.toContain('Engineering');
  expect(wire).not.toContain(idsOf('sa').company);
  // Two people without a department: below k, so not named to the provider.
  expect(toolResults(sent).at(-1)).toMatchObject({ departments: [{ department: 'Other groups', headcount: 'suppressed' }], total: 2 });
});

test('provider failure: a clear error with retry; the request is counted and nothing is left reserved', async ({ page }) => {
  await open(page, 'hr');
  const usageOf = () => sql<{ status: string }>(`select status from hr.ai_usage_logs where "userId"='${idsOf('hr').user}' order by "createdAt"`).map((r) => r.status);
  const before = usageOf(); // usage rows are history: earlier tests' rows stay
  await ask(page, 'FAIL: who is absent today?');
  // Next.js also renders an empty role="alert" route announcer: match the page's alert by its text.
  const alert = page.getByRole('alert').filter({ hasText: /temporarily unavailable|try again/i });
  await expect(alert).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' }).first()).toBeVisible();
  expect(usageOf()).toEqual([...before, 'PROVIDER_ERROR']); // one request, one row, despite the provider retries
  expect(sql(`select id from hr.ai_usage_reservations`)).toEqual([]);
  expect(sql(`select id from hr.ai_messages`)).toEqual([]);
});

test.describe('responsive', () => {
  for (const width of [1440, 768, 390] as const) {
    test(`${width}px: answer cards and sources fit; wide tables scroll inside their own box`, async ({ page }) => {
      await page.setViewportSize({ width, height: 860 });
      await open(page, 'hr');
      await ask(page, 'Who is absent today?');
      const table = log(page).getByRole('table', { name: 'Not at work today' });
      await expect(table).toBeVisible();
      const fit = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const scrollsX = (el: Element | null) => {
          for (let n = el; n && n !== document.body; n = n.parentElement) if (/(auto|scroll)/.test(getComputedStyle(n).overflowX)) return true;
          return false;
        };
        const offenders: string[] = [];
        for (const el of Array.from(document.querySelectorAll('[role="log"] *'))) {
          const r = el.getBoundingClientRect();
          if (r.width && r.right > vw + 1 && !scrollsX(el.parentElement)) offenders.push(el.tagName);
        }
        return { pageScrollWidth: document.documentElement.scrollWidth, vw, offenders };
      });
      expect(fit.offenders).toEqual([]);
      expect(fit.pageScrollWidth).toBeLessThanOrEqual(fit.vw);
      await expect(log(page).getByRole('list', { name: 'Sources' })).toBeVisible();
      await page.screenshot({ path: path.join(OUT, `ai-hr-${width}.png`), fullPage: false });
    });
  }
});
