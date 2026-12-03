import { z } from 'zod';
import type { AiCard, AiSource } from '@gsc/contracts';
import type { TenantDb, TenantRunner } from '../../../database/tenant';
import { logger as defaultLogger } from '../../../shared/utils/logger';
import { loadCalendar } from '../../dashboard/workforce-metrics';
import type { AiToolCall, AiToolDefinition } from '../providers/ai-provider';
import { DEFAULT_MIN_GROUP_SIZE, createGroupPrivacy } from './group-privacy';
import { HR_TOOLS } from './hr.tools';
import { ToolDeniedError, type AiTool, type ToolCaller } from './tool.types';

/**
 * Executes the model's tool calls. The model's request is untrusted input from end to end:
 *   - only names in the allowlist (HR_TOOLS) that the caller's permissions make available can run;
 *   - arguments are parsed as JSON and validated by the tool's strict Zod schema;
 *   - each call runs in its own tenant transaction (company from the validated membership, RLS) that is switched to
 *     READ ONLY in PostgreSQL, through a facade that exposes read operations only: a tool cannot write HR data even
 *     if it had a bug;
 *   - small groups are suppressed in what goes to the model (`group-privacy.ts`, k = AI_MIN_GROUP_SIZE): the
 *     threshold is server configuration, not an argument, so the model cannot lower it;
 *   - the text returned to the model is size-capped; failures are reported as short codes, never as stack traces or
 *     database errors.
 * Logs carry metadata only (tool name, outcome, duration), never arguments or results.
 */

/** Text sent back to the model for one tool call. */
export const MAX_TOOL_RESULT_CHARS = 6_000;

const READ_OPERATIONS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy']);

/** Wraps a tenant facade so that only read operations are reachable. */
export function readOnlyDb(db: TenantDb): TenantDb {
  return new Proxy(db, {
    get(target, model: string) {
      const delegate = target[model as keyof TenantDb];
      if (!delegate) return delegate;
      return new Proxy(delegate, {
        get(d, op: string) {
          if (!READ_OPERATIONS.has(op)) throw new ToolDeniedError();
          return d[op];
        },
      });
    },
  }) as TenantDb;
}

export type ToolOutcome = 'ok' | 'unknown_tool' | 'invalid_arguments' | 'not_permitted' | 'failed';

export interface ToolExecution {
  call: AiToolCall;
  outcome: ToolOutcome;
  /** JSON text for the model (`role: tool`). */
  content: string;
  source?: AiSource;
  cards: AiCard[];
}

type Log = Pick<typeof defaultLogger, 'info' | 'warn' | 'error'>;

export function createToolRunner(deps: { run: TenantRunner; tools?: readonly AiTool[]; now?: () => Date; logger?: Log; monotonic?: () => number; minGroupSize?: number }) {
  const tools = deps.tools ?? HR_TOOLS;
  const minGroupSize = deps.minGroupSize ?? DEFAULT_MIN_GROUP_SIZE;
  createGroupPrivacy(minGroupSize); // validates the threshold at startup
  const byName = new Map(tools.map((t) => [t.name, t]));
  const now = deps.now ?? (() => new Date());
  const log = deps.logger ?? defaultLogger;
  const monotonic = deps.monotonic ?? (() => performance.now());

  return {
    /** Tool definitions the model may see for this caller (the allowlist filtered by the caller's permissions). */
    definitionsFor(caller: ToolCaller): AiToolDefinition[] {
      return tools
        .filter((t) => t.available(caller))
        .map((t) => {
          const parameters = z.toJSONSchema(t.args, { io: 'input' }) as Record<string, unknown>;
          delete parameters.$schema; // the provider wants a bare object schema
          return { name: t.name, description: t.description, parameters };
        });
    },

    async execute(caller: ToolCaller, call: AiToolCall, meta: { requestId?: string } = {}): Promise<ToolExecution> {
      const started = monotonic();
      const done = (outcome: ToolOutcome, body: Record<string, unknown>, extra: Partial<ToolExecution> = {}): ToolExecution => {
        log[outcome === 'failed' ? 'error' : outcome === 'ok' ? 'info' : 'warn'](
          { event: 'ai.tool', requestId: meta.requestId, companyId: caller.companyId, userId: caller.userId, tool: byName.has(call.name) ? call.name : 'unknown', outcome, latencyMs: Math.round(monotonic() - started), cards: extra.cards?.length ?? 0 },
          'AI tool call',
        );
        let content = JSON.stringify(body);
        if (content.length > MAX_TOOL_RESULT_CHARS) content = JSON.stringify({ error: 'result_too_large', note: 'Tell the user the result is too large to summarise; the table shown to them has the details.' });
        return { call, outcome, content, cards: [], ...extra };
      };

      const tool = byName.get(call.name);
      // Same answer for "no such tool" and "not yours": the model learns nothing about tools it was not offered.
      if (!tool || !tool.available(caller)) return done(tool ? 'not_permitted' : 'unknown_tool', { error: 'tool_not_available' });

      let raw: unknown;
      try {
        raw = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
      } catch {
        return done('invalid_arguments', { error: 'invalid_arguments', note: 'Arguments must be a JSON object.' });
      }
      const parsed = tool.args.safeParse(raw);
      if (!parsed.success) return done('invalid_arguments', { error: 'invalid_arguments', fields: parsed.error.issues.slice(0, 5).map((i: { path: PropertyKey[] }) => i.path.map(String).join('.') || '(root)') });

      try {
        const at = now();
        const privacy = createGroupPrivacy(minGroupSize);
        const output = await deps.run({ companyId: caller.companyId }, async (db, tx) => {
          await tx.$executeRaw`SET LOCAL transaction_read_only = on`;
          const view = readOnlyDb(db);
          const calendar = await loadCalendar(view, at);
          return tool.run({ db: view, caller, calendar, now: at, privacy }, parsed.data);
        });
        const source: AiSource = { kind: tool.name, label: output.source.label, generatedAt: at.toISOString(), ...(output.source.period ? { period: output.source.period } : {}), ...(output.source.scope ? { scope: output.source.scope } : {}) };
        const privacyNote = privacy.note();
        return done('ok', { ...output.forModel, ...(privacyNote ? { privacy: privacyNote } : {}), generatedAt: source.generatedAt }, { source, cards: output.cards });
      } catch (err) {
        if (err instanceof ToolDeniedError) return done('not_permitted', { error: 'not_permitted', note: 'The user does not have access to this information.' });
        log.error({ event: 'ai.tool.error', requestId: meta.requestId, tool: tool.name, err: err instanceof Error ? { name: err.name, code: (err as { code?: string }).code } : undefined }, 'AI tool failed');
        return done('failed', { error: 'tool_failed', note: 'The data could not be loaded. Tell the user to try again later.' });
      }
    },
  };
}

export type ToolRunner = ReturnType<typeof createToolRunner>;
