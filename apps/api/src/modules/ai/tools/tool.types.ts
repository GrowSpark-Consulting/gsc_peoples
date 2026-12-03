import type { z } from 'zod';
import type { AiCard } from '@gsc/contracts';
import type { TenantDb } from '../../../database/tenant';
import { resolveTeamEmployeeIds } from '../../authorization/team-scope';
import type { WorkforceCalendar } from '../../dashboard/workforce-metrics';
import type { GroupPrivacy } from './group-privacy';

/**
 * HR data tools (AI PRD module 2). The model may only NAME a tool and propose arguments; everything else is decided
 * here, on the server, from the validated membership:
 *   - which tools are offered at all (`available`, from the caller's permissions),
 *   - the arguments' shape (Zod, strict: unknown keys and wrong types are refused),
 *   - what data the call covers (`resolveScope`: company, the caller's team, or the caller only),
 *   - what goes back to the model (`forModel`: aggregates and company vocabulary, never employee names or contact
 *     details) and what goes only to the user's browser (`cards`, built from the same authorised query).
 * A tool never receives an employee id, user id, company id or role from the model.
 */

export interface ToolCaller {
  userId: string;
  companyId: string;
  /** The caller's own employee record, from the membership (null for accounts without one). */
  employeeId: string | null;
  permissions: readonly string[];
}

export interface ToolContext {
  /** Read-only, tenant-scoped database view (writes are refused by the proxy AND by PostgreSQL). */
  db: TenantDb;
  caller: ToolCaller;
  calendar: WorkforceCalendar;
  now: Date;
  /** Small-group suppression for `forModel` (k from server configuration, never from the model). One per call. */
  privacy: GroupPrivacy;
}

export type DataScopeKind = 'company' | 'team' | 'self';

export interface ToolOutput {
  /** Sent to the provider. Aggregates only: counts, sums, department / leave-type / status names, the caller's own numbers. */
  forModel: Record<string, unknown>;
  source: { label: string; period?: string; scope?: DataScopeKind };
  /** Shown to the caller only, never sent to the provider. May name employees the caller is authorised to see. */
  cards: AiCard[];
}

export interface AiTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  args: S;
  /** Permission pre-check: a tool the caller could never use is not offered to the model. */
  available(caller: ToolCaller): boolean;
  run(ctx: ToolContext, args: z.output<S>): Promise<ToolOutput>;
}

/** Thrown by a tool when the caller has no scope for the request (reported to the model as `not_permitted`). */
export class ToolDeniedError extends Error {
  constructor() {
    super('The caller is not permitted to use this tool');
  }
}

export type DataScope = { kind: 'company' } | { kind: 'team' | 'self'; employeeIds: string[] };

export interface ScopePermissions {
  all?: readonly string[];
  team?: readonly string[];
  self?: readonly string[];
}

const hasAll = (caller: ToolCaller, perms: readonly string[] | undefined) => Boolean(perms?.length) && perms!.every((p) => caller.permissions.includes(p));

/** True if the caller holds any scope of `perms`. */
export const hasAnyScope = (caller: ToolCaller, perms: ScopePermissions) =>
  hasAll(caller, perms.all) || (hasAll(caller, perms.team) && caller.employeeId !== null) || (hasAll(caller, perms.self) && caller.employeeId !== null);

/**
 * The widest scope the caller's permissions give: company > team (direct and indirect reports, resolved on the
 * server) > self. Each level requires ALL permissions listed for it. Null: no access.
 */
export async function resolveScope(db: TenantDb, caller: ToolCaller, perms: ScopePermissions): Promise<DataScope | null> {
  if (hasAll(caller, perms.all)) return { kind: 'company' };
  if (hasAll(caller, perms.team) && caller.employeeId) return { kind: 'team', employeeIds: await resolveTeamEmployeeIds(db, caller.employeeId) };
  if (hasAll(caller, perms.self) && caller.employeeId) return { kind: 'self', employeeIds: [caller.employeeId] };
  return null;
}

export async function requireScope(db: TenantDb, caller: ToolCaller, perms: ScopePermissions): Promise<DataScope> {
  const scope = await resolveScope(db, caller, perms);
  if (!scope) throw new ToolDeniedError();
  return scope;
}

/** Where-clause fragment for `employees` rows in scope. */
export const employeeInScope = (s: DataScope) => (s.kind === 'company' ? {} : { id: { in: s.employeeIds } });
/** Where-clause fragment for rows owned by an employee (`employeeId` column) in scope. */
export const ownedInScope = (s: DataScope) => (s.kind === 'company' ? {} : { employeeId: { in: s.employeeIds } });
