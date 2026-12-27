import { canAdministerOrganisation, canEditExpenseWindow } from '@/lib/roles';

/**
 * Server-safe capability rules — shared by API routes (e.g. flc-eligibility)
 * and the client `usePermissions` hook so rules never drift.
 */

export const LEADER_ROLES = [
    'DENOMINATION_LEADER',
    'OVERSIGHT_LEADER',
    'CAMPUS_LEADER',
    'STREAM_LEADER',
    'COUNCIL_LEADER',
] as const;

export const APPROVER_ROLES = [
    'SUPERADMIN',
    'DENOMINATION_ADMIN',
    'OVERSIGHT_ADMIN',
    'CAMPUS_ADMIN',
] as const;

/** Roles whose organisation has child churches. Campus is the lowest level. */
const HAS_CHILD_CHURCHES_PREFIX = ['DENOMINATION', 'OVERSIGHT'] as const;

export interface Permissions {
    role: string | null;
    roles: string[];
    isSuperAdmin: boolean;
    isAdmin: boolean;
    isLeader: boolean;
    /** Holds a bank account directly rather than overseeing churches. */
    isAccountHolder: boolean;
    /** May create, edit or close churches and accounts. */
    canAdministerOrganisations: boolean;
    /** May approve or decline withdrawal requests. */
    canApprove: boolean;
    /** May create and edit users. */
    canManageUsers: boolean;
    /** Their organisation has churches beneath it — campuses do not. */
    canSeeChurches: boolean;
    /** May browse the accounts directory (account holders only use their own). */
    canSeeAccounts: boolean;
    canSeeAnalytics: boolean;
    /** May change a withdrawal-submission window: campus admins their own, super admins any campus's. */
    canEditExpenseWindow: boolean;
    /** Records entries directly rather than submitting them for approval. */
    recordsDirectly: boolean;
}

export function computePermissions(rawRole?: string | null, rawRoles?: string[] | null): Permissions {
    const role = (rawRole || '').toUpperCase() || null;
    const roles = (rawRoles || []).map((r: string) => r.toUpperCase());

    const isSuperAdmin = role === 'SUPERADMIN' || roles.includes('SUPERADMIN');
    const isAdmin = !!role && role.endsWith('_ADMIN');
    const isLeader = !!role && (LEADER_ROLES as readonly string[]).includes(role);
    const isAccountHolder = role === 'COUNCIL_LEADER' || role === 'STREAM_LEADER';

    const canSeeChurches = isSuperAdmin
        || HAS_CHILD_CHURCHES_PREFIX.some(p => !!role && role.startsWith(p));

    return {
        role,
        roles,
        isSuperAdmin,
        isAdmin,
        isLeader,
        isAccountHolder,
        canAdministerOrganisations: canAdministerOrganisation(role),
        canApprove: !!role && (APPROVER_ROLES as readonly string[]).includes(role),
        canManageUsers: isAdmin || isSuperAdmin,
        canSeeChurches,
        // Account holders only ever use their own account.
        canSeeAccounts: isSuperAdmin || isAdmin || (isLeader && !isAccountHolder),
        canSeeAnalytics: isAdmin || isSuperAdmin
            || ['DENOMINATION_LEADER', 'OVERSIGHT_LEADER', 'CAMPUS_LEADER'].includes(role || ''),
        canEditExpenseWindow: canEditExpenseWindow(role),
        recordsDirectly: isSuperAdmin,
    };
}
