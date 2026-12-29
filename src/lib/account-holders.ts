// Server-only lookups and changes for the people who hold an account.
//
// A holder is a UserRole row with the account's leader role. An account may
// have any number of holders, all with the same rights: each may request
// withdrawals alone, and managers still approve every one.
import crypto from 'crypto';
import { Prisma, type OrganisationLevel, type Role } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { lockAccount, LOCK_TX, type Db } from '@/lib/account-lock';
import { uniquePhones } from '@/lib/holders';
import { isBankAccount } from '@/lib/org-model';
import { getLeaderRoleForLevel } from '@/lib/organisations';
import { RECEIPT_ENFORCEMENT_START_DATE } from '@/lib/receipt-compliance';
import { formatGhanaPhone } from '@/lib/sms';

const HOLDER_ROLE: Role = 'COUNCIL_LEADER';

export interface Holder {
    id: string;
    name: string | null;
    email: string;
    phone: string | null;
}

/**
 * Everyone holding an account (or leading a church), longest-serving first.
 * Archived users are left out.
 */
export async function getAccountHolders(
    organisationId: string,
    level: OrganisationLevel | null = 'COUNCIL',
    db: Db = prisma,
): Promise<Holder[]> {
    const roles = await db.userRole.findMany({
        where: {
            organisationId,
            role: getLeaderRoleForLevel(level ?? 'COUNCIL'),
            user: { archived: false },
        },
        select: { user: { select: { id: true, name: true, email: true, phone: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return roles.map(r => r.user);
}

/** The phone numbers to alert about an account: every holder, each number once. */
export async function getHolderPhones(organisationId: string, level?: OrganisationLevel | null): Promise<string[]> {
    return uniquePhones(await getAccountHolders(organisationId, level), formatGhanaPhone);
}

/** Whether a user holds this account, whichever of their roles is active. */
export async function isHolderOf(userId: string, accountId: string): Promise<boolean> {
    const role = await prisma.userRole.findFirst({
        where: { userId, organisationId: accountId, role: HOLDER_ROLE },
        select: { id: true },
    });
    return role !== null;
}

export interface HolderSummary extends Holder {
    title: string | null;
    image: string | null;
    /** Withdrawal requests by this holder still waiting for a decision. */
    pendingRequests: number;
    /** This holder's approved withdrawals with no receipt, overdue or not. */
    missingReceipts: number;
}

/** Holders with what each still has open on the account, for the manage-holders screen. */
export async function getHolderSummaries(accountId: string): Promise<HolderSummary[]> {
    const own = { organisationId: accountId, type: 'EXPENSE' as const };
    const [roles, pending, missing] = await Promise.all([
        prisma.userRole.findMany({
            where: { organisationId: accountId, role: HOLDER_ROLE },
            select: { user: { select: { id: true, name: true, email: true, phone: true, title: true, image: true } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
        prisma.transaction.groupBy({ by: ['userId'], where: { ...own, status: 'PENDING' }, _count: { _all: true } }),
        prisma.transaction.groupBy({
            by: ['userId'],
            where: {
                ...own,
                status: 'APPROVED',
                isCharge: false,
                receiptWaived: false,
                transferId: null,
                approvedAt: { gte: RECEIPT_ENFORCEMENT_START_DATE },
                files: { none: {} },
            },
            _count: { _all: true },
        }),
    ]);
    const pendingBy = new Map(pending.map(p => [p.userId, p._count._all]));
    const missingBy = new Map(missing.map(m => [m.userId, m._count._all]));
    return roles.map(({ user }) => ({
        ...user,
        pendingRequests: pendingBy.get(user.id) ?? 0,
        missingReceipts: missingBy.get(user.id) ?? 0,
    }));
}

/** A holder change that cannot go ahead, with the HTTP status that describes why. */
export class HolderError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'HolderError';
    }
}

async function loadOpenAccount(tx: Db, accountId: string) {
    await lockAccount(tx, accountId);
    const account = await tx.organisation.findUnique({
        where: { id: accountId },
        select: { name: true, level: true, isActive: true },
    });
    if (!account || !isBankAccount(account.level)) throw new HolderError('Account not found', 404);
    if (!account.isActive) throw new HolderError('This account is closed. Reopen it before changing its holders.', 400);
    return account;
}

const holderSnapshot = async (tx: Db, accountId: string) =>
    (await getAccountHolders(accountId, 'COUNCIL', tx)).map(h => ({ id: h.id, name: h.name }));

/**
 * Add a holder without affecting the existing ones. The role, the user's active
 * role and the audit entry are written together or not at all.
 */
export async function addAccountHolder({ accountId, userId, actorId }: { accountId: string; userId: string; actorId: string }) {
    try {
        return await prisma.$transaction(async tx => {
            const account = await loadOpenAccount(tx, accountId);
            const user = await tx.user.findUnique({
                where: { id: userId },
                select: { id: true, name: true, email: true, archived: true, activeRole: true, _count: { select: { userRoles: true } } },
            });
            if (!user) throw new HolderError('Selected holder not found', 404);
            if (user.archived) throw new HolderError('This user is archived. Restore them before making them a holder.', 400);

            const before = await holderSnapshot(tx, accountId);
            const now = new Date();
            const role = await tx.userRole.create({
                data: { id: crypto.randomUUID(), userId, role: HOLDER_ROLE, organisationId: accountId, updatedAt: now },
            });

            // Someone's first role becomes their active one. Super admins and HQ
            // managers may have no UserRole row, so check they aren't demoted.
            const isFirstRole = user._count.userRoles === 0
                && user.activeRole !== 'SUPERADMIN' && user.activeRole !== 'DENOMINATION_ADMIN';
            if (isFirstRole) {
                await tx.user.update({
                    where: { id: userId },
                    data: { organisationId: accountId, bankAccountId: null, activeRole: HOLDER_ROLE, activeUserRoleId: role.id, updatedAt: now },
                });
            }

            await tx.auditLog.create({
                data: {
                    id: crypto.randomUUID(),
                    userId: actorId,
                    actionType: 'ROLE_CHANGE',
                    entityType: 'Organisation',
                    entityId: accountId,
                    beforeData: { holders: before },
                    afterData: { holders: await holderSnapshot(tx, accountId) },
                    description: `Added ${user.name || user.email} as a holder of ${account.name}`,
                    severity: 'MEDIUM',
                },
            });
            return { user, accountName: account.name, isFirstRole };
        }, LOCK_TX);
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new HolderError('This person already holds the account', 409);
        }
        throw error;
    }
}

/**
 * Remove one holder, leaving the others in place. Their transactions stay on
 * the ledger; pending requests still wait for a manager, and missing receipts
 * still count against the account.
 */
export async function removeAccountHolder({ accountId, userId, actorId }: { accountId: string; userId: string; actorId: string }) {
    return prisma.$transaction(async tx => {
        const account = await loadOpenAccount(tx, accountId);
        const role = await tx.userRole.findFirst({
            where: { userId, organisationId: accountId, role: HOLDER_ROLE },
            include: { user: { select: { name: true, email: true, activeRole: true, activeUserRoleId: true } } },
        });
        if (!role) throw new HolderError('This person does not hold the account', 404);

        const before = await holderSnapshot(tx, accountId);
        // `role.user` was read before the delete, which clears activeUserRoleId.
        const wasActive = role.user.activeUserRoleId === role.id;
        await tx.userRole.delete({ where: { id: role.id } });

        const next = await tx.userRole.findFirst({ where: { userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
        if (wasActive || (!next && role.user.activeRole === HOLDER_ROLE)) {
            await tx.user.update({
                where: { id: userId },
                data: {
                    activeUserRoleId: next?.id ?? null,
                    activeRole: next?.role ?? null,
                    organisationId: next?.organisationId ?? null,
                    // Cleared so the sync trigger refills it; it skips a set value.
                    bankAccountId: null,
                    updatedAt: new Date(),
                },
            });
        }

        await tx.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: actorId,
                actionType: 'ROLE_CHANGE',
                entityType: 'Organisation',
                entityId: accountId,
                beforeData: { holders: before },
                afterData: { holders: await holderSnapshot(tx, accountId) },
                description: `Removed ${role.user.name || role.user.email} as a holder of ${account.name}`,
                severity: 'MEDIUM',
            },
        });
    }, LOCK_TX);
}
