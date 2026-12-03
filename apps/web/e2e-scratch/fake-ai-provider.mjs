/**
 * Local stand-in for the AI provider in the browser suite. It speaks the OpenAI-compatible Chat Completions shape
 * the Groq provider calls (`POST {GROQ_BASE_URL}/chat/completions`), so the REAL API path runs end to end: notice
 * gate, quotas, persistence and usage rows. Only the model is fake. Listens on 127.0.0.1 only and never forwards
 * anything anywhere, so no text typed in a test can reach Groq or any other external service.
 *
 * - The answer is deterministic: a message containing "RICH" gets a long markdown answer (list, table, a very long
 *   unbroken token); anything else gets "Fake answer to: <message>".
 * - Tool calling (only when the API offers `tools`, i.e. AI_HR_TOOLS_ENABLED=true): a question matching TOOL_RULES gets a
 *   `tool_calls` response for that tool, but only if the API offered it; otherwise "I cannot see that information.".
 *   After the tool result comes back, the answer quotes it verbatim ("Answer from <tool>: <json>"), so tests can see
 *   exactly what the provider received. "FORGE" asks for get_absent_employees even when it was NOT offered (a
 *   misbehaving model); "FAIL" answers HTTP 500 (provider outage).
 * - `GET /requests` returns the request bodies received so far (for privacy assertions); `DELETE /requests` clears them.
 * - Only the throwaway bearer token from playwright.scratch.config.ts is accepted (anything else: 401).
 */
import http from 'node:http';

const PORT = Number(process.env.E2E_FAKE_AI_PORT ?? 4427);
const KEY = process.env.E2E_FAKE_AI_KEY ?? 'e2e-fake-ai-key-not-a-secret';
const LONG_WORD = 'Supercalifragilisticexpialidocious'.repeat(12);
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

const received = [];

/** Question -> tool, first match wins. */
const TOOL_RULES = [
  [/on leave this week/i, 'get_leave_calendar', { period: 'this_week' }],
  [/absent/i, 'get_absent_employees', {}],
  [/headcount|department/i, 'get_department_statistics', {}],
  [/leave (do i have|left|balance)/i, 'get_leave_balance', {}],
  [/pending/i, 'get_pending_leave_requests', {}],
  [/onboarding/i, 'get_onboarding_progress', {}],
  [/attendance/i, 'get_attendance_summary', { period: 'this_month' }],
  [/how many employees|currently active/i, 'get_employee_statistics', {}],
];

/** The completion for a request: plain text, or a tool call. */
function complete(body) {
  const messages = body.messages ?? [];
  const lastTurn = messages.at(-1);
  const question = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const offered = new Set((body.tools ?? []).map((t) => t.function?.name));
  if (lastTurn?.role === 'tool') {
    const call = [...messages].reverse().find((m) => m.role === 'assistant' && m.tool_calls)?.tool_calls?.[0];
    return { content: `Answer from ${call?.function?.name ?? 'tool'}: ${lastTurn.content}` };
  }
  const sys = messages.find((m) => m.role === 'system')?.content ?? '';
  if (sys.includes('observation summaries')) {
    try {
      const payload = JSON.parse(question);
      const sentences = (payload.observations ?? []).map((o) => ({
        id: o.id,
        text: `AI summary (${o.area}): ${Object.values(o.facts ?? {}).join(' / ')}.`,
      }));
      return { content: JSON.stringify({ sentences }) };
    } catch {
      return { content: '{"sentences":[]}' };
    }
  }
  if (question.includes('FORGE')) return { toolCall: ['get_absent_employees', {}] };
  if (body.tools) {
    const rule = TOOL_RULES.find(([re]) => re.test(question));
    if (rule && offered.has(rule[1])) return { toolCall: [rule[1], rule[2]] };
    if (rule) return { content: 'I cannot see that information.' };
  }
  return { content: question.includes('RICH') ? RICH_ANSWER : `Fake answer to: ${question}` };
}
let callSeq = 0;

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

http
  .createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/' && req.method === 'GET') return send(res, 200, { ok: true });
      if (req.url === '/requests' && req.method === 'GET') return send(res, 200, received);
      if (req.url === '/requests' && req.method === 'DELETE') {
        received.length = 0;
        return send(res, 200, { ok: true });
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${KEY}`) return send(res, 401, { error: { code: 'invalid_api_key' } });
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(res, 400, { error: { code: 'bad_json' } });
        }
        received.push(body);
        const question = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
        if (question.includes('FAIL')) return send(res, 500, { error: { code: 'internal_error', message: 'fake outage' } });
        const out = complete(body);
        const message = out.toolCall
          ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${++callSeq}`, type: 'function', function: { name: out.toolCall[0], arguments: JSON.stringify(out.toolCall[1]) } }] }
          : { role: 'assistant', content: out.content };
        // a short delay so the "writing" indicator is observable
        return setTimeout(
          () =>
            send(res, 200, {
              model: 'e2e-fake-model',
              choices: [{ message, finish_reason: out.toolCall ? 'tool_calls' : 'stop' }],
              usage: { prompt_tokens: 12, completion_tokens: 34 },
            }),
          400,
        );
      }
      send(res, 404, { error: { code: 'not_found' } });
    });
  })
  .listen(PORT, '127.0.0.1');
