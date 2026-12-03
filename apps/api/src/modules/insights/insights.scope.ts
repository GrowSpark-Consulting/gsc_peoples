import { PERMISSIONS } from '@gsc/contracts';
import type { TenantDb } from '../../database/tenant';
import { ForbiddenError } from '../../shared/errors';
import { resolveScope, type DataScope, type ScopePermissions, type ToolCaller } from '../ai/tools/tool.types';

/**
 * Who sees which workforce-intelligence section, and over whom. Reuses the HR data tools' scope resolution
 * (company > team > self, team = direct and indirect reports resolved on the server), so the insights page, the
 * dashboards and the assistant agree on scope. Every level needs the DASHBOARD permission of that level AND the
 * module's read permission of that level; the caller's identity, company and permissions come from the validated
 * membership only.
 *
 *   overview    company | team          (employees never see workforce figures)
 *   attendance  company | team | self
 *   leave       company | team | self
 *   onboarding  company | self          (managers have no onboarding access, PRD matrix)
 *   observations company | team         (employees never get observations)
 */

const P = PERMISSIONS;

export type InsightSection = 'overview' | 'attendance' | 'leave' | 'onboarding' | 'observations';

export const SECTION_SCOPES: Record<InsightSection, ScopePermissions> = {
  overview: { all: [P.DASHBOARD_READ_ALL, P.EMPLOYEE_READ_ALL], team: [P.DASHBOARD_READ_TEAM, P.EMPLOYEE_READ_TEAM] },
  attendance: { all: [P.DASHBOARD_READ_ALL, P.ATTENDANCE_READ_ALL], team: [P.DASHBOARD_READ_TEAM, P.ATTENDANCE_READ_TEAM], self: [P.DASHBOARD_READ_SELF, P.ATTENDANCE_READ_SELF] },
  leave: { all: [P.DASHBOARD_READ_ALL, P.LEAVE_READ_ALL], team: [P.DASHBOARD_READ_TEAM, P.LEAVE_READ_TEAM], self: [P.DASHBOARD_READ_SELF, P.LEAVE_READ_SELF] },
  onboarding: { all: [P.DASHBOARD_READ_ALL, P.ONBOARDING_READ_ALL], self: [P.DASHBOARD_READ_SELF, P.ONBOARDING_READ_SELF] },
  // Observations combine workforce, attendance and leave figures, so each level needs all of them.
  observations: {
    all: [P.DASHBOARD_READ_ALL, P.EMPLOYEE_READ_ALL, P.ATTENDANCE_READ_ALL, P.LEAVE_READ_ALL],
    team: [P.DASHBOARD_READ_TEAM, P.EMPLOYEE_READ_TEAM, P.ATTENDANCE_READ_TEAM, P.LEAVE_READ_TEAM],
  },
};

/** The routes accept any of these; each section then resolves its own scope (and may still refuse). */
export const ANY_INSIGHTS_PERMISSION = [P.DASHBOARD_READ_ALL, P.DASHBOARD_READ_TEAM, P.DASHBOARD_READ_SELF] as const;

export type InsightsCaller = ToolCaller;

/** The caller's scope for a section, or 403. */
export async function sectionScope(db: TenantDb, caller: InsightsCaller, section: InsightSection): Promise<DataScope> {
  const scope = await resolveScope(db, caller, SECTION_SCOPES[section]);
  if (!scope) throw new ForbiddenError('You do not have access to this information');
  return scope;
}

/** Whether a caller could get any scope for a section (no database access: team membership is not needed here). */
export function mayAccess(caller: Pick<InsightsCaller, 'permissions' | 'employeeId'>, section: InsightSection): boolean {
  const perms = SECTION_SCOPES[section];
  const has = (list?: readonly string[]) => Boolean(list?.length) && list!.every((p) => caller.permissions.includes(p));
  return has(perms.all) || ((has(perms.team) || has(perms.self)) && caller.employeeId !== null);
}
