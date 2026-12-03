# AI tool security model

Date: 2026-12-03. Applies to the HR data tools (`apps/api/src/modules/ai/tools`). Principle: **the model is an
untrusted client.** Everything it asks for is checked as if it came from the browser of the user it is answering.

## Boundaries, in the order a tool call passes them

| # | Control | Where | Test |
|---|---|---|---|
| 1 | Feature flag: no tools at all unless `AI_HR_TOOLS_ENABLED=true` (default false) | `ai.service.ts` | `ai.api.test.ts` |
| 2 | Identity, company and permissions come from the session, never from the model or the browser | `ai.controller.ts` `callerOf` | `ai.api.test.ts` |
| 3 | Allowlist: only the 10 tools in `HR_TOOLS`; unknown names answer `tool_not_available` | `tool-runner.ts` | `tool-runner.test.ts` |
| 4 | Permission pre-check: the model is offered, and may call, only tools `available(caller)` allows; a forbidden tool gives the same answer as an unknown one | `tool-runner.ts` | role matrix test |
| 5 | Strict argument schemas (`z.strictObject`, enums, bounds); extra fields such as `companyId` are refused; no tool takes an identity argument | `hr.tools.ts` | invalid-arguments tests, closed-schema test |
| 6 | Scope resolution on the server: company > team (`resolveTeamEmployeeIds`) > self, each level needing all its permissions | `tool.types.ts` | `hr-tools.integration.test.ts` |
| 7 | Tenant transaction (`createTenantRunner`): `app.company_id` set from the session; PostgreSQL RLS isolates companies | tenant runner, RLS | cross-company integration test |
| 8 | Read-only: the facade refuses every write method, and the transaction runs `SET LOCAL transaction_read_only = on` | `readOnlyDb`, `tool-runner.ts` | unit test + PostgreSQL test |
| 9 | Fixed queries only: no SQL text, column names or filters are taken from the model; free text (a department name) is matched with escaped `LIKE` | `hr.tools.ts` | integration |
| 10 | Minimisation: the model receives aggregates without names; people lists go to the user as cards | `hr.tools.ts` | "no names in model input" integration test |
| 10a | Small-group suppression of `forModel` (k = `AI_MIN_GROUP_SIZE`, server-side; not an argument): small counts suppressed, partitions with secondary suppression, small named groups merged, small populations not described | `group-privacy.ts`, each tool | `group-privacy.test.ts`, integration "small-group suppression with real data" |
| 11 | Bounds: 2 tool rounds, 4 calls per response, 6,000 characters per result, 50 rows per table | service, provider, runner | unit tests |
| 12 | Errors: the model gets a short code (`failed`, `not_permitted`, `invalid_arguments`), never error text | `tool-runner.ts` | failure test |
| 13 | Logs: tool name, outcome, duration, request id; never arguments or results | `tool-runner.ts` | logging test |
| 14 | Prompt injection: tool results are data; the prompt says so, but security does not rely on the prompt (1-13 hold whatever the model does) | `system.prompt.ts` | forged tool call test |
| 15 | No actions: no tool writes, approves, rejects or changes anything | allowlist | role matrix |

## What the model could still do

- Word an answer wrongly. Figures are shown again in server-built cards, and the UI asks users to check answers.
- Ask for data the user is allowed to see in a way the user did not intend (for example a larger period). This stays
  within the user's own access.
- Repeat a department or leave-type name, or a count, from a tool result to the provider. This is the intended data
  flow and is what approval P8 covers.

## Adding a tool (checklist)

1. Strict args schema without identity fields; `available()` from permissions; scope through `resolveScope`.
2. Reads through `ctx.db` only; reuse the module's existing calculation; cap rows at `TABLE_ROW_LIMIT`.
3. `forModel` without names, emails, phone numbers, ID numbers, free-text reasons or notes; every team/company count of
   people goes through `ctx.privacy` (`count`, `partition`, `groups`, `tooSmall`/`hideAll`), with a real-data test.
4. Add it to `HR_TOOLS`, the role matrix test and an integration test for each scope; update this document and the
   privacy notice if the categories of data sent change (and bump the notice version if they do).
