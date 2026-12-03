import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { API, apiCall, resetDb, signIn, sql, type Who } from './support';

/**
 * AI assistant UI against the real API and the scratch database. The API runs with AI_ENABLED=true, but its provider
 * is the LOCAL fake (e2e-scratch/fake-ai-provider.mjs on 127.0.0.1, wired in playwright.scratch.config.ts) with a
 * throwaway key, so NO request can reach Groq. Chat, the notice gate, persistence, history, switching, feedback,
 * deletion and isolation all go through the real API and database. Only the AI-off state is simulated in the
 * browser (by answering /ai/usage), because the real API is on in this suite.
 */

const OUT = path.resolve(__dirname, '../test-results/responsive');
const FAKE_AI = `http://127.0.0.1:${process.env.E2E_FAKE_AI_PORT ?? 4427}`;
const WIDTHS = [1440, 1280, 1024, 768, 390, 360] as const;
const HEIGHT = 860;
const PAGE = '/dashboard/ai-assistant';
// Effective notice version for this suite's API configuration (provider groq, no retention period set).
const NOTICE_VERSION = '2026-12-03+groq.rnone';
const LONG_WORD = 'Supercalifragilisticexpialidocious'.repeat(12);
const q = (s: string) => s.replace(/'/g, "''");

// Every sql() call starts a process, so ids are looked up once per user and seeding is one statement per call.
const ids = new Map<Who, { user: string; company: string }>();
function idsOf(who: Who) {
  let v = ids.get(who);
  if (!v) {
    const row = sql<{ user: string; company: string }>(
      `select u.id "user", m."companyId" company from hr.users u join hr.company_memberships m on m."userId"=u.id where u.email='${who}@e2e.local'`,
    )[0]!;
    v = { user: row.user, company: row.company };
    ids.set(who, v);
  }
  return v;
}
const companyOf = (who: Who) => idsOf(who).company;

function acknowledge(who: Who) {
  const { user, company } = idsOf(who);
  sql(`insert into hr.ai_notice_acknowledgements (id,"companyId","userId","noticeVersion") values (gen_random_uuid(),'${company}','${user}','${NOTICE_VERSION}') on conflict do nothing returning id`);
}

/** Seeds `count` conversations (title from `titleOf(i)`, newest first by i) of one question and one answer each, in ONE statement. */
function seedConversations(who: Who, count: number, titleOf: (i: number) => string, answerOf: (i: number) => string) {
  const { user, company } = idsOf(who);
  const rows = Array.from({ length: count }, (_, k) => `(${k + 1}, '${q(titleOf(k + 1))}', '${q(answerOf(k + 1))}')`).join(',');
  return sql<{ i: number; conv: string; answerId: string }>(
    `with src(i, title, answer) as (values ${rows}),
     conv as (insert into hr.ai_conversations (id,"companyId","userId",title,"updatedAt")
              select gen_random_uuid(), '${company}', '${user}', title, now() - make_interval(mins => i) from src returning id, title),
     j as (select src.*, conv.id conv from src join conv on conv.title = src.title),
     u as (insert into hr.ai_messages (id,"companyId","conversationId",role,content,"createdAt")
           select gen_random_uuid(), '${company}', conv, 'USER', 'Question about ' || title, now() - interval '2 seconds' from j returning id),
     a as (insert into hr.ai_messages (id,"companyId","conversationId",role,content,model,"createdAt")
           select gen_random_uuid(), '${company}', conv, 'ASSISTANT', answer, 'test-model', now() - interval '1 second' from j returning id, "conversationId")
     select j.i, j.conv, a.id "answerId" from j join a on a."conversationId" = j.conv order by j.i`,
  );
}

function seedConversation(who: Who, title: string, answer: string, ageMinutes = 0) {
  const { conv, answerId } = seedConversations(who, 1, () => title, () => answer)[0]!;
  if (ageMinutes) sql(`update hr.ai_conversations set "updatedAt" = now() - make_interval(mins => ${ageMinutes}) where id='${conv}' returning id`);
  return { conv, answerId };
}

const RICH_ANSWER = [
  'Here is a **suggested outline** for the policy:',
  '',
  '1. Purpose and scope',
  '2. Eligibility and accrual',
  '3. How to request leave',
  '',
  '| Leave type | Typical days |',
  '|---|---|',
  '| Casual | 12 |',
  '| Sick | 10 |',
  '',
  `A very long unbroken token to check wrapping: ${LONG_WORD}`,
].join('\n');

type ProviderRequest = { model: string; messages: { role: string; content: string }[] };
const providerRequests = async (): Promise<ProviderRequest[]> => (await fetch(`${FAKE_AI}/requests`)).json() as Promise<ProviderRequest[]>;
const clearProviderRequests = () => fetch(`${FAKE_AI}/requests`, { method: 'DELETE' });

async function overflow(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const scrollsX = (el: Element | null) => {
      for (let n = el; n && n !== document.body; n = n.parentElement) if (/(auto|scroll)/.test(getComputedStyle(n).overflowX)) return true;
      return false;
    };
    const offenders: string[] = [];
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none' || s.position === 'fixed') continue;
      if (r.right > vw + 1 && !scrollsX(el.parentElement)) offenders.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ').slice(0, 3).join('.')} right=${Math.round(r.right)}`);
      if (offenders.length >= 8) break;
    }
    return { pageScrollWidth: document.documentElement.scrollWidth, vw, offenders };
  });
}

/**
 * Finds the nearest vertically scrolling ancestor of the element matched by `selector` and checks that it really
 * scrolls: content taller than the box, and scrollTop moves when asked to (and the document does not).
 */
async function scrollsVertically(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false } as const;
    let box: HTMLElement | null = el as HTMLElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    if (!box) return { found: true, scroller: false } as const;
    const before = box.scrollTop;
    const docBefore = document.documentElement.scrollTop;
    box.scrollTop = before === 0 ? box.scrollHeight : 0;
    const moved = box.scrollTop !== before;
    const docMoved = document.documentElement.scrollTop !== docBefore;
    box.scrollTop = before;
    return { found: true, scroller: true, overflowing: box.scrollHeight > box.clientHeight + 1, moved, docMoved } as const;
  }, selector);
}

test.beforeAll(() => {
  resetDb();
  fs.mkdirSync(OUT, { recursive: true });
});
test.beforeEach(async () => {
  sql(`delete from hr.ai_conversations returning id`);
  sql(`delete from hr.ai_notice_acknowledgements returning id`);
  await clearProviderRequests();
});

test('unauthenticated: the page sends the visitor to sign in and the AI API answers 401', async ({ page }) => {
  await page.goto(PAGE);
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByLabel('Message the AI assistant')).toHaveCount(0);
  for (const [method, url] of [
    ['GET', '/ai/conversations'],
    ['GET', '/ai/notice'],
    ['POST', '/ai/chat'],
  ] as const) {
    const res = await page.request.fetch(`${API}${url}`, { method, headers: { 'Content-Type': 'application/json' }, data: method === 'POST' ? '{"message":"hi"}' : undefined });
    expect(res.status(), `${method} ${url}`).toBe(401);
  }
  expect(await providerRequests()).toEqual([]);
});

test('the privacy notice comes first, the API refuses chat until it is accepted, and it is stored once', async ({ page }) => {
  await signIn(page, 'team');
  await page.getByRole('link', { name: 'AI Assistant' }).first().click();
  await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
  await expect(page.getByRole('link', { name: 'AI Assistant' }).first()).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('link', { name: 'Dashboard' }).first()).not.toHaveAttribute('aria-current', 'page');

  await expect(page.getByRole('heading', { name: 'Before you use the AI assistant' })).toBeVisible();
  await expect(page.getByLabel('Message the AI assistant')).toHaveCount(0);
  // the API refuses chat before the notice is accepted, whatever the UI does; nothing reaches the provider or the DB
  const refused = await apiCall(page, 'POST', '/ai/chat', { message: 'hi' });
  expect(refused.status).toBe(428);
  expect(refused.json?.error?.code).toBe('AI_NOTICE_REQUIRED');
  expect(await providerRequests()).toEqual([]);
  expect(sql(`select id from hr.ai_conversations`)).toHaveLength(0);

  await page.getByRole('button', { name: 'I understand, continue' }).click();
  await expect(page.getByLabel('Message the AI assistant')).toBeEnabled();
  expect(sql(`select "noticeVersion" v from hr.ai_notice_acknowledgements where "userId"='${idsOf('team').user}'`)).toEqual([{ v: NOTICE_VERSION }]);

  await page.reload();
  await expect(page.getByLabel('Message the AI assistant')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Before you use the AI assistant' })).toHaveCount(0);
  expect(sql(`select id from hr.ai_notice_acknowledgements where "userId"='${idsOf('team').user}'`)).toHaveLength(1);
});

test('chat through the real API: a conversation is created and continued, and the provider sees no identity', async ({ page }) => {
  acknowledge('team');
  await signIn(page, 'team');
  await page.goto(PAGE);
  const box = page.getByLabel('Message the AI assistant');
  await box.fill('Outline a leave policy RICH');
  await box.press('Enter');
  await expect(page.getByText('The assistant is writing an answer')).toBeAttached();
  const log = page.getByRole('log', { name: 'Conversation' });
  await expect(log.getByText('suggested outline')).toBeVisible();
  await expect(log.getByRole('table')).toBeVisible();
  await expect(box).toHaveValue('');

  // persisted by the real API
  const convs = sql<{ id: string; title: string }>(`select id, title from hr.ai_conversations where "userId"='${idsOf('team').user}'`);
  expect(convs).toHaveLength(1);
  const history = page.getByRole('complementary', { name: 'Conversation history' });
  await expect(history.getByRole('button', { name: new RegExp(`^${convs[0]!.title.slice(0, 15)}`) })).toBeVisible();

  // continue the same conversation
  await box.fill('And a shorter version?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(log.getByText('Fake answer to: And a shorter version?')).toBeVisible();
  expect(sql(`select role from hr.ai_messages where "conversationId"='${convs[0]!.id}' order by "createdAt"`).map((r) => r.role)).toEqual(['USER', 'ASSISTANT', 'USER', 'ASSISTANT']);
  expect(sql(`select id from hr.ai_conversations`)).toHaveLength(1);
  expect(sql(`select status from hr.ai_usage_logs where "userId"='${idsOf('team').user}' and status='SUCCESS'`).length).toBeGreaterThanOrEqual(2);

  // what the provider received: the user's own turns only, no email, ids or company
  const sent = await providerRequests();
  expect(sent).toHaveLength(2);
  expect(sent[1]!.messages.filter((m) => m.role !== 'system').map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  const wire = JSON.stringify(sent);
  for (const secret of ['team@e2e.local', idsOf('team').user, companyOf('team')]) expect(wire).not.toContain(secret);
});

test('AI_HR_TOOLS_ENABLED=false (this suite): no tools are offered, no HR data is read, the notice says so', async ({ page }) => {
  await signIn(page, 'hr');
  await page.goto(PAGE);
  await expect(page.getByText(/cannot see your company’s HR records/)).toBeVisible();
  await page.getByRole('button', { name: 'I understand, continue' }).click();
  expect(sql(`select "noticeVersion" v from hr.ai_notice_acknowledgements where "userId"='${idsOf('hr').user}'`)).toEqual([{ v: NOTICE_VERSION }]); // no ".hr"
  await expect(page.getByText(/does not have access to your company’s HR records/)).toBeVisible(); // empty-state copy
  const box = page.getByLabel('Message the AI assistant');
  await box.fill('Who is absent today?');
  await box.press('Enter');
  const log = page.getByRole('log', { name: 'Conversation' });
  await expect(log.getByText('Fake answer to: Who is absent today?')).toBeVisible();
  await expect(log.getByRole('list', { name: 'Sources' })).toHaveCount(0);
  await expect(log.getByRole('table')).toHaveCount(0);
  const sent = (await providerRequests()) as (ProviderRequest & { tools?: unknown })[];
  expect(sent).toHaveLength(1);
  expect(sent[0]!.tools).toBeUndefined();
  expect(sql(`select metadata from hr.ai_messages where role='ASSISTANT'`)).toEqual([{ metadata: null }]);
});

test('switching between stored conversations, and starting a new one', async ({ page }) => {
  acknowledge('team');
  seedConversation('team', 'Onboarding checklist', 'Answer about onboarding steps.', 5);
  seedConversation('team', 'Holiday announcement', 'Answer about the holiday email.', 1);
  await signIn(page, 'team');
  await page.goto(PAGE);
  const history = page.getByRole('complementary', { name: 'Conversation history' });
  const log = page.getByRole('log', { name: 'Conversation' });

  await history.getByRole('button', { name: /^Onboarding checklist/ }).click();
  await expect(log.getByText('Answer about onboarding steps.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Onboarding checklist' })).toBeVisible();

  await history.getByRole('button', { name: /^Holiday announcement/ }).click();
  await expect(log.getByText('Answer about the holiday email.')).toBeVisible();
  await expect(page.getByText('Answer about onboarding steps.')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Holiday announcement' })).toBeVisible();

  // a message sent now continues the OPEN conversation, not the other one
  await page.getByLabel('Message the AI assistant').fill('Make it shorter');
  await page.getByLabel('Message the AI assistant').press('Enter');
  await expect(log.getByText('Fake answer to: Make it shorter')).toBeVisible();
  const counts = sql<{ title: string; n: number }>(
    `select c.title, count(m.id)::int n from hr.ai_conversations c join hr.ai_messages m on m."conversationId"=c.id group by c.title order by c.title`,
  );
  expect(counts).toEqual([
    { title: 'Holiday announcement', n: 4 },
    { title: 'Onboarding checklist', n: 2 },
  ]);

  await history.getByRole('button', { name: 'New conversation' }).first().click();
  await expect(page.getByText('How can I help?')).toBeVisible();
  await expect(page.getByText('Answer about the holiday email.')).toHaveCount(0);
});

test('history: open a stored conversation, rate, comment, remove the rating, then delete after confirming', async ({ page }) => {
  acknowledge('team');
  const { conv, answerId } = seedConversation('team', 'Welcome note draft', 'Dear team, please welcome our new colleague.');
  await signIn(page, 'team');
  await page.goto(PAGE);

  await page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^Welcome note draft/ }).click();
  await expect(page.getByText('Dear team, please welcome our new colleague.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Welcome note draft' })).toBeVisible();

  await page.getByRole('button', { name: 'Helpful', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Helpful', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => sql(`select rating from hr.ai_feedback where "messageId"='${answerId}'`)).toEqual([{ rating: 'HELPFUL' }]);
  await page.getByRole('button', { name: 'Add comment' }).click();
  await page.getByRole('dialog', { name: 'Add a comment' }).getByRole('textbox', { name: 'Comment' }).fill('Friendly tone');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => sql(`select comment from hr.ai_feedback where "messageId"='${answerId}'`)).toEqual([{ comment: 'Friendly tone' }]);

  // change to "Not helpful"
  await page.getByRole('button', { name: 'Not helpful' }).click();
  await expect(page.getByRole('button', { name: 'Not helpful' })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => sql(`select rating from hr.ai_feedback where "messageId"='${answerId}'`)).toEqual([{ rating: 'NOT_HELPFUL' }]);

  await page.reload();
  await page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^Welcome note draft/ }).click();
  await expect(page.getByRole('button', { name: 'Not helpful' })).toHaveAttribute('aria-pressed', 'true'); // persisted

  // remove the rating: pressing the active button again clears it (DELETE), in the UI and in the database
  await page.getByRole('button', { name: 'Not helpful' }).click();
  await expect(page.getByRole('button', { name: 'Not helpful' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: 'Helpful', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => sql(`select id from hr.ai_feedback where "messageId"='${answerId}'`)).toHaveLength(0);

  await page.getByRole('button', { name: 'Helpful', exact: true }).click();
  await expect.poll(() => sql(`select rating from hr.ai_feedback where "messageId"='${answerId}'`)).toEqual([{ rating: 'HELPFUL' }]);

  await page.getByRole('button', { name: 'Delete conversation: Welcome note draft' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this conversation?' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(sql(`select id from hr.ai_conversations where id='${conv}'`)).toHaveLength(1);
  await page.getByRole('button', { name: 'Delete conversation: Welcome note draft' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText(/No conversations yet/).first()).toBeVisible();
  expect(sql(`select id from hr.ai_conversations where id='${conv}'`)).toHaveLength(0);
  expect(sql(`select id from hr.ai_feedback where "messageId"='${answerId}'`)).toHaveLength(0); // cascaded
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
});

test('AI turned off (simulated in the browser): history stays readable, the composer is disabled', async ({ page }) => {
  acknowledge('team');
  seedConversation('team', 'Earlier chat', 'An earlier answer.');
  await signIn(page, 'team');
  await page.route('**/api/v1/ai/usage**', (route) =>
    route.fulfill({
      json: { data: { scope: 'self', days: 1, since: new Date().toISOString(), enabled: false, totals: { requests: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 }, today: { userRequests: 0, userLimit: 30 } } },
    }),
  );
  await page.goto(PAGE);
  await expect(page.getByText(/turned off right now/)).toBeVisible();
  await expect(page.getByLabel('Message the AI assistant')).toBeDisabled();
  await page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^Earlier chat/ }).click();
  await expect(page.getByText('An earlier answer.')).toBeVisible();
});

test("isolation: a colleague's and another company's conversations never appear and cannot be opened or rated", async ({ page }) => {
  acknowledge('team');
  const peer = seedConversation('peer', 'Peer private chat', 'peer answer');
  const other = seedConversation('empb', 'Company B chat', 'b answer');
  seedConversation('team', 'My own chat', 'mine');
  await signIn(page, 'team');
  await page.goto(PAGE);
  const history = page.getByRole('complementary', { name: 'Conversation history' });
  await expect(history.getByRole('button', { name: /^My own chat/ })).toBeVisible();
  await expect(page.getByText('Peer private chat')).toHaveCount(0);
  await expect(page.getByText('Company B chat')).toHaveCount(0);
  for (const c of [peer, other]) {
    expect((await apiCall(page, 'GET', `/ai/conversations/${c.conv}`)).status).toBe(404);
    expect((await apiCall(page, 'DELETE', `/ai/conversations/${c.conv}`)).status).toBe(404);
    // continuing someone else's conversation is refused too, before any provider call
    expect((await apiCall(page, 'POST', '/ai/chat', { conversationId: c.conv, message: 'hi' })).status).toBe(404);
  }
  const csrf = decodeURIComponent((await page.context().cookies(API)).find((c) => c.name === 'gsc_csrf')?.value ?? '');
  for (const c of [peer, other]) {
    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await page.request.fetch(`${API}/ai/messages/${c.answerId}/feedback`, {
        method,
        headers: { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
        data: method === 'PUT' ? JSON.stringify({ rating: 'NOT_HELPFUL' }) : undefined,
      });
      expect(res.status(), `${method} feedback`).toBe(404);
    }
  }
  expect(sql(`select id from hr.ai_conversations`)).toHaveLength(3);
  expect(sql(`select id from hr.ai_feedback`)).toHaveLength(0);
  expect(await providerRequests()).toEqual([]);
});

test.describe('responsive', () => {
  for (const width of WIDTHS) {
    test(`${width}px: no horizontal overflow, composer usable, history and thread scroll, long text wraps`, async ({ page }) => {
      acknowledge('team');
      // enough conversations that the history list must scroll; number 1 is the newest and holds the long answer
      seedConversations('team', 20, (i) => `Conversation number ${i} with a fairly long title that must truncate`, (i) => (i === 1 ? RICH_ANSWER : 'Short answer.'));
      await page.setViewportSize({ width, height: HEIGHT });
      await signIn(page, 'team');
      await page.goto(PAGE);
      const failures: string[] = [];

      // empty state first (suggestions, composer)
      await expect(page.getByText('How can I help?')).toBeVisible();
      await page.screenshot({ path: path.join(OUT, `ai-assistant-empty-${width}.png`) });

      // open the conversation with the long answer, checking that the history list scrolls on its own
      if (width >= 1024) {
        await expect(page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^Conversation number 1 / })).toBeVisible();
        const s = await scrollsVertically(page, 'aside[aria-label="Conversation history"] ul[aria-label="Your conversations"]');
        if (!s.found || !s.scroller || !s.overflowing || !s.moved || s.docMoved) failures.push(`history sidebar does not scroll on its own: ${JSON.stringify(s)}`);
        await page.getByRole('complementary', { name: 'Conversation history' }).getByRole('button', { name: /^Conversation number 1 / }).click();
      } else {
        await expect(page.getByRole('complementary', { name: 'Conversation history' })).toBeHidden();
        await page.getByRole('button', { name: 'Show conversation history' }).click();
        const drawer = page.getByRole('dialog', { name: 'Conversations' });
        await expect(drawer).toBeVisible();
        await expect(drawer.getByRole('button', { name: /^Conversation number 1 / })).toBeVisible();
        const s = await scrollsVertically(page, '[role="dialog"] ul[aria-label="Your conversations"]');
        if (!s.found || !s.scroller || !s.overflowing || !s.moved) failures.push(`history drawer does not scroll: ${JSON.stringify(s)}`);
        // wait for the slide-in to finish, then check the open drawer itself fits and its delete control is on screen
        await drawer.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
        const panel = await drawer.boundingBox();
        if (!panel || panel.x < -1 || panel.x + panel.width > width + 1) failures.push(`history drawer does not fit the viewport: ${JSON.stringify(panel)}`);
        const del = await drawer.getByRole('button', { name: /^Delete conversation: Conversation number 1 / }).boundingBox();
        if (!del || del.x < 0 || del.x + del.width > width + 1) failures.push(`delete control off-screen in the drawer: ${JSON.stringify(del)}`);
        await expect(drawer.getByRole('button', { name: /^Delete conversation: Conversation number 1 / })).toHaveCSS('opacity', '1');
        await page.screenshot({ path: path.join(OUT, `ai-assistant-history-${width}.png`) });
        await drawer.getByRole('button', { name: /^Conversation number 1 / }).click();
        await expect(drawer).toBeHidden();
      }
      await expect(page.getByText('suggested outline')).toBeVisible();
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.screenshot({ path: path.join(OUT, `ai-assistant-thread-${width}.png`) });

      const o = await overflow(page);
      if (o.pageScrollWidth > o.vw + 1) failures.push(`page scrolls horizontally (${o.pageScrollWidth} > ${o.vw})`);
      if (o.offenders.length) failures.push(`overflow: ${o.offenders.join(' | ')}`);

      // the thread scrolls inside its own box when the answer is taller than it (always at this height on small
      // screens; on wide screens only check that it is a scroll container that does not move the document)
      const t = await scrollsVertically(page, '[role="log"][aria-label="Conversation"]');
      if (!t.found || !t.scroller) failures.push(`thread is not inside a scroll container: ${JSON.stringify(t)}`);
      else if (t.overflowing && (!t.moved || t.docMoved)) failures.push(`thread does not scroll on its own: ${JSON.stringify(t)}`);

      const composer = await page.getByLabel('Message the AI assistant').boundingBox();
      if (!composer || composer.y + composer.height > HEIGHT + 1 || composer.y < 0) failures.push(`composer not fully visible: ${JSON.stringify(composer)}`);
      const send = await page.getByRole('button', { name: 'Send message' }).boundingBox();
      if (!send || send.x + send.width > width + 1) failures.push(`send button off-screen: ${JSON.stringify(send)}`);

      // the long token wraps inside the answer column instead of widening it
      const log = await page.getByRole('log', { name: 'Conversation' }).boundingBox();
      const longText = await page.getByText(/A very long unbroken token/).boundingBox();
      if (!log || !longText || longText.x + longText.width > log.x + log.width + 1) failures.push(`long text overflows the thread: ${JSON.stringify({ log, longText })}`);

      // the page itself does not scroll vertically: only the thread and the history list do
      const docScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
      if (docScroll > 2) failures.push(`page scrolls vertically by ${docScroll}px`);

      expect(failures, failures.join('\n')).toEqual([]);

      // the composer is usable at this width: type a long multi-line message and send it through the real API
      const box = page.getByLabel('Message the AI assistant');
      await box.fill(`Line one\nLine two with a long word ${LONG_WORD.slice(0, 120)}`);
      await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
      const grown = await box.boundingBox();
      expect(grown && grown.y + grown.height <= HEIGHT + 1, `composer pushed off-screen while typing: ${JSON.stringify(grown)}`).toBe(true);
      await page.getByRole('button', { name: 'Send message' }).click();
      await expect(page.getByRole('log', { name: 'Conversation' }).getByText(/Fake answer to: Line one/)).toBeVisible();
      const o2 = await overflow(page);
      expect(o2.pageScrollWidth, 'page scrolls horizontally after sending').toBeLessThanOrEqual(o2.vw + 1);
    });
  }
});
