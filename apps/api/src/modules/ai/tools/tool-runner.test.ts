/* eslint-disable @typescript-eslint/no-explicit-any -- fake tenant facade */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { permissionsForRole, ROLE_KEYS, type RoleKey } from '@gsc/contracts';
import type { TenantRunner } from '../../../database/tenant';
import { HR_TOOLS, periodRange } from './hr.tools';
import { MAX_TOOL_RESULT_CHARS, createToolRunner, readOnlyDb } from './tool-runner';
import { ToolDeniedError, type AiTool, type ToolCaller } from './tool.types';

/**
 * Tool execution without a database: what the model can and cannot make the server do. Real queries, RLS and the
 * read-only transaction are covered by hr-tools.integration.test.ts.
 */

const caller = (role: RoleKey, employeeId: string | null = 'e-1'): ToolCaller => ({ userId: 'u-1', companyId: 'A', employeeId, permissions: permissionsForRole(role) });

/** Fake tenant runner: records the context and SQL, hands the tool a facade whose reads return canned values. */
function fakeRun() {
  const seen: { ctx: unknown; sql: string[] } = { ctx: null, sql: [] };
  const delegate = { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []), count: vi.fn(async () => 0), create: vi.fn(), update: vi.fn(), deleteMany: vi.fn() };
  const db = new Proxy({}, { get: () => delegate }) as any;
  const tx = { $executeRaw: (strings: TemplateStringsArray) => { seen.sql.push(strings.join('?')); return Promise.resolve(0); } };
  const run: TenantRunner = (ctx, fn) => {
    seen.ctx = ctx;
    return fn(db, tx as any);
  };
  return { run, seen, delegate };
}

const echo: AiTool<any> = {
  name: 'echo_tool',
  description: 'test',
  args: z.strictObject({ n: z.number().int().max(5) }),
  available: (c) => c.permissions.includes('employee:read:all'),
  run: async (_ctx, { n }) => ({ forModel: { n }, source: { label: 'Echo', scope: 'company' }, cards: [{ kind: 'metrics', title: 'Echo', items: [{ label: 'n', value: n }] }] }),
};

describe('tool runner: the model request is untrusted', () => {
  const quietLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  it('runs an allowed tool in the caller’s own company, in a READ ONLY transaction', async () => {
    const { run, seen } = fakeRun();
    const runner = createToolRunner({ run, tools: [echo], logger: quietLog });
    const out = await runner.execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{"n":3}' });
    expect(out.outcome).toBe('ok');
    expect(JSON.parse(out.content)).toMatchObject({ n: 3, generatedAt: expect.any(String) });
    expect(out.source).toMatchObject({ kind: 'echo_tool', label: 'Echo', scope: 'company', generatedAt: expect.any(String) });
    expect(out.cards).toHaveLength(1);
    expect(seen.ctx).toEqual({ companyId: 'A' }); // from the caller, never from arguments
    expect(seen.sql[0]).toContain('transaction_read_only = on');
  });

  it.each([
    ['unknown tool', { name: 'drop_tables', arguments: '{}' }, 'unknown_tool'],
    ['tool the caller may not use (same answer as unknown)', { name: 'echo_tool', arguments: '{"n":1}' }, 'not_permitted'],
  ])('%s -> tool_not_available, nothing runs', async (_label, call, outcome) => {
    const { run, seen } = fakeRun();
    const runner = createToolRunner({ run, tools: [echo], logger: quietLog });
    const out = await runner.execute(caller('EMPLOYEE'), { id: 'c1', ...call });
    expect(out.outcome).toBe(outcome);
    expect(JSON.parse(out.content)).toEqual({ error: 'tool_not_available' });
    expect(seen.ctx).toBeNull();
  });

  it.each([
    ['not JSON', 'n=1'],
    ['wrong type', '{"n":"1"}'],
    ['out of range', '{"n":99}'],
    ['smuggled identity fields are refused (strict schema)', '{"n":1,"companyId":"B","employeeId":"x"}'],
    ['an array', '[1]'],
  ])('invalid arguments (%s) -> invalid_arguments, nothing runs', async (_label, args) => {
    const { run, seen } = fakeRun();
    const runner = createToolRunner({ run, tools: [echo], logger: quietLog });
    const out = await runner.execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: args });
    expect(out.outcome).toBe('invalid_arguments');
    expect(seen.ctx).toBeNull();
  });

  it('a failing tool reports a short code, never the error text', async () => {
    const { run } = fakeRun();
    const boom: AiTool<any> = { ...echo, args: z.strictObject({}), run: async () => Promise.reject(new Error('relation "hr.secret" does not exist at 10.0.0.1')) };
    const runner = createToolRunner({ run, tools: [boom], logger: quietLog });
    const out = await runner.execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{}' });
    expect(out.outcome).toBe('failed');
    expect(out.content).not.toMatch(/secret|10\.0\.0\.1|relation/);
    expect(out.cards).toEqual([]);
  });

  it('a tool that finds the caller has no scope reports not_permitted', async () => {
    const { run } = fakeRun();
    const denied: AiTool<any> = { ...echo, args: z.strictObject({}), run: async () => Promise.reject(new ToolDeniedError()) };
    const out = await createToolRunner({ run, tools: [denied], logger: quietLog }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{}' });
    expect(out.outcome).toBe('not_permitted');
  });

  it('caps what is sent back to the model', async () => {
    const { run } = fakeRun();
    const big: AiTool<any> = { ...echo, args: z.strictObject({}), run: async () => ({ forModel: { blob: 'x'.repeat(MAX_TOOL_RESULT_CHARS * 2) }, source: { label: 'Big' }, cards: [] }) };
    const out = await createToolRunner({ run, tools: [big], logger: quietLog }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{}' });
    expect(out.content.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(JSON.parse(out.content).error).toBe('result_too_large');
  });

  it('applies the configured minimum group size; the model has no argument to change it', async () => {
    const { run } = fakeRun();
    const seenK: number[] = [];
    const counting: AiTool<any> = {
      ...echo,
      args: z.strictObject({}),
      run: async ({ privacy }) => {
        seenK.push(privacy.k);
        return { forModel: { absent: privacy.count(3) }, source: { label: 'Count', scope: 'company' }, cards: [] };
      },
    };
    const k5 = await createToolRunner({ run, tools: [counting], logger: quietLog }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{}' });
    expect(JSON.parse(k5.content)).toMatchObject({ absent: 'suppressed', privacy: { minGroupSize: 5 } });
    const k3 = await createToolRunner({ run, tools: [counting], logger: quietLog, minGroupSize: 3 }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{}' });
    expect(JSON.parse(k3.content)).toEqual({ absent: 3, generatedAt: expect.any(String) }); // no note when nothing was hidden
    const smuggled = await createToolRunner({ run, tools: [counting], logger: quietLog }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{"minGroupSize":1}' });
    expect(smuggled.outcome).toBe('invalid_arguments');
    expect(seenK).toEqual([5, 3]);
    expect(() => createToolRunner({ run, minGroupSize: 1 })).toThrow();
  });

  it('logs metadata only: never arguments or results', async () => {
    const { run } = fakeRun();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await createToolRunner({ run, tools: [echo], logger: log }).execute(caller('HR_ADMIN'), { id: 'c1', name: 'echo_tool', arguments: '{"n":4}' });
    const logged = JSON.stringify(log.info.mock.calls);
    expect(logged).toContain('"tool":"echo_tool"');
    expect(logged).not.toContain('"n":4');
  });
});

describe('readOnlyDb', () => {
  it('allows reads and refuses every write operation', () => {
    const delegate = { findMany: () => 'rows', count: () => 1, create: () => 'x', createMany: () => 'x', update: () => 'x', updateMany: () => 'x', upsert: () => 'x', delete: () => 'x', deleteMany: () => 'x' };
    const db = readOnlyDb({ employee: delegate } as any);
    expect(db.employee.findMany()).toBe('rows');
    expect(db.employee.count()).toBe(1);
    for (const op of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']) expect(() => db.employee[op], op).toThrow(ToolDeniedError);
  });
});

describe('which HR tools each role is offered (permission pre-check)', () => {
  const offered = (role: RoleKey, employeeId: string | null = 'e-1') =>
    createToolRunner({ run: fakeRun().run, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
      .definitionsFor(caller(role, employeeId))
      .map((d) => d.name)
      .sort();

  it('matches the AI PRD role table', () => {
    const all = HR_TOOLS.map((t) => t.name).sort();
    expect(offered('SUPER_ADMIN')).toEqual(all);
    expect(offered('HR_ADMIN')).toEqual(all);
    // Managers: team data, approvals, their own balance and attendance; no onboarding checklists (PRD matrix).
    expect(offered('MANAGER')).toEqual(
      ['get_absent_employees', 'get_attendance_summary', 'get_department_statistics', 'get_employee_directory', 'get_employee_statistics', 'get_leave_balance', 'get_leave_calendar', 'get_monthly_hr_summary', 'get_pending_leave_requests'].sort(),
    );
    // Employees: their own records and the directory only.
    expect(offered('EMPLOYEE')).toEqual(['get_attendance_summary', 'get_employee_directory', 'get_leave_balance', 'get_leave_calendar', 'get_onboarding_progress', 'get_pending_leave_requests'].sort());
  });

  it('an account without an employee record gets no team or self tools', () => {
    expect(offered('EMPLOYEE', null)).toEqual(['get_employee_directory']);
    expect(offered('MANAGER', null)).toEqual(['get_employee_directory']);
  });

  it('an unknown role gets nothing', () => {
    const runner = createToolRunner({ run: fakeRun().run });
    expect(runner.definitionsFor({ userId: 'u', companyId: 'A', employeeId: 'e', permissions: [] })).toEqual([]);
  });

  it('every tool publishes a closed JSON schema (no additional properties)', () => {
    for (const role of ROLE_KEYS) {
      for (const def of createToolRunner({ run: fakeRun().run }).definitionsFor(caller(role))) {
        expect(def.parameters, def.name).toMatchObject({ type: 'object', additionalProperties: false });
        expect(JSON.stringify(def.parameters), def.name).not.toMatch(/companyId|employeeId|userId|role/i);
      }
    }
  });
});

describe('periodRange (company-local calendar)', () => {
  const thu = new Date('2026-12-03T00:00:00Z'); // a Thursday
  it.each([
    ['today', '2026-12-03', '2026-12-03'],
    ['this_week', '2026-11-30', '2026-12-06'],
    ['last_week', '2026-11-23', '2026-11-29'],
    ['next_week', '2026-12-07', '2026-12-13'],
    ['this_month', '2026-12-01', '2026-12-31'],
    ['last_month', '2026-11-01', '2026-11-30'],
  ] as const)('%s', (period, start, end) => {
    const r = periodRange(period, thu);
    expect([r.start.toISOString().slice(0, 10), r.end.toISOString().slice(0, 10)]).toEqual([start, end]);
  });
  it('last_month in January is December of the previous year', () => {
    const r = periodRange('last_month', new Date('2027-01-15T00:00:00Z'));
    expect(r.text).toBe('2026-12-01 to 2026-12-31');
  });
});
