// Server-only checks for the "unreceipted approval" request block.
//
// Rule: while an account has an APPROVED withdrawal more than 24 hours old with
// no uploaded receipt, none of its holders can submit new requests on it. The
// block belongs to the account, not the person: on a joint account a holder
// could otherwise keep withdrawing around another's missing receipt. Any holder
// can clear it by uploading. A holder's other accounts are unaffected.
//
// Only requests approved on/after RECEIPT_ENFORCEMENT_START_DATE count, so
// older approvals are grandfathered in. Never counted:
//   - transaction charges (isCharge): bank/MoMo fees, so no receipt exists
//   - waived receipts (receiptWaived)
//   - entries managers make themselves, transfers and public requests included
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

export const RECEIPT_ENFORCEMENT_START_DATE = new Date('2026-07-08T00:00:00Z');
const RECEIPT_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;

export interface OverdueReceiptTransaction {
    id: string;
    description: string;
    amount: string;
    approvedAt: Date;
    organisationId: string;
    organisationName: string;
    requestedBy: { id: string; name: string | null };
}

function overdueWhere(now: Date): Prisma.TransactionWhereInput {
    return {
        type: 'EXPENSE',
        isCharge: false,
        receiptWaived: false,
        status: 'APPROVED',
        approvedAt: {
            gte: RECEIPT_ENFORCEMENT_START_DATE,
            lte: new Date(now.getTime() - RECEIPT_GRACE_PERIOD_MS),
        },
        files: { none: {} },
    };
}

async function findOverdue(where: Prisma.TransactionWhereInput): Promise<OverdueReceiptTransaction[]> {
    const transactions = await prisma.transaction.findMany({
        where,
        select: {
            id: true,
            description: true,
            amount: true,
            approvedAt: true,
            organisationId: true,
            organisation: { select: { name: true } },
            user: { select: { id: true, name: true } },
        },
        orderBy: { approvedAt: 'asc' },
    });

    return transactions.map((t) => ({
        id: t.id,
        description: t.description,
        amount: t.amount.toString(),
        approvedAt: t.approvedAt as Date,
        organisationId: t.organisationId,
        organisationName: t.organisation.name,
        requestedBy: t.user,
    }));
}

/** All overdue unreceipted approved expenses across an admin's scope (null = global). */
export async function getScopeOverdueReceipts(
    organisationIds: string[] | null,
    now: Date = new Date(),
): Promise<OverdueReceiptTransaction[]> {
    if (organisationIds !== null && organisationIds.length === 0) return [];
    return findOverdue({
        ...overdueWhere(now),
        ...(organisationIds ? { organisationId: { in: organisationIds } } : {}),
    });
}

/** One person's own overdue receipts, across every account. */
export async function getOwnOverdueReceipts(userId: string, now: Date = new Date()): Promise<OverdueReceiptTransaction[]> {
    return findOverdue({ ...overdueWhere(now), userId });
}

/**
 * Overdue receipts that block new requests on an account, whoever requested them.
 *
 * Counts requests by current holders and by people with no manager role. The
 * second part keeps a removed holder's missing receipts counting, so removing
 * someone does not quietly lift the block; a manager can waive them. Anything
 * `requesterId` requested themselves counts whatever roles they have.
 */
export async function getAccountOverdueReceipts(
    accountId: string,
    requesterId: string,
    now: Date = new Date(),
): Promise<OverdueReceiptTransaction[]> {
    return findOverdue({
        ...overdueWhere(now),
        organisationId: accountId,
        transferId: null,
        publicExpenseRequest: { is: null },
        user: {
            OR: [
                { id: requesterId },
                { userRoles: { some: { organisationId: accountId, role: 'COUNCIL_LEADER' } } },
                {
                    userRoles: { none: { role: { in: ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN', 'STREAM_ADMIN', 'COUNCIL_ADMIN'] } } },
                    // Spelled out because SQL's `<>` drops nulls, and a removed
                    // holder with no other role has a null activeRole.
                    OR: [{ activeRole: null }, { activeRole: { notIn: ['SUPERADMIN', 'DENOMINATION_ADMIN'] } }],
                },
            ],
        },
    });
}
