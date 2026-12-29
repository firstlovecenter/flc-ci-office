import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getApiSession } from '@/lib/auth';
import crypto from 'crypto';
import { getCurrentWeek, formatNumber } from '@/lib/utils';
import { sendSms } from '@/lib/sms';
import { generatePendingApprovalRequestSms, generateDebitAlertSms, generatePublicExpenseLeaderApprovedSms, generatePublicExpenseLeaderDeclinedSms } from '@/lib/sms-templates';
import { getDescendantOrganisationIds } from '@/lib/organisations';
import { getHolderPhones } from '@/lib/account-holders';
import { toDecimal, gt, isPositive, moneyToString, toMoney2dp } from '@/lib/money';
import { getOrganisationApprovedBalance, getOrganisationAvailableBalance } from '@/lib/balance';
import { lockAccount, LOCK_TX } from '@/lib/account-lock';

export const dynamic = 'force-dynamic';

async function resolveCampusAdminOrgId(session: any): Promise<string | undefined> {
    if (session.user.activeUserRole?.role === 'CAMPUS_ADMIN') {
        return session.user.activeUserRole?.organisationId ?? undefined;
    }
    const campusUserRole = await prisma.userRole.findFirst({
        where: { userId: session.user.id, role: 'CAMPUS_ADMIN' },
        select: { organisationId: true },
    });
    return campusUserRole?.organisationId ?? undefined;
}

function hasCampusAdminAccess(session: any): boolean {
    const userRoles = Array.isArray(session.user.roles)
        ? session.user.roles.map((r: string) => (typeof r === 'string' ? r.toUpperCase() : ''))
        : [];
    return (session.user.role || '').toUpperCase() === 'CAMPUS_ADMIN' || userRoles.includes('CAMPUS_ADMIN');
}

// Auth-protected: CAMPUS_ADMIN can process or reject public expense requests
/** Thrown to roll back a withdrawal whose request someone else just processed. */
class RequestAlreadyProcessed extends Error {}

export async function PATCH(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    if (!hasCampusAdminAccess(session)) {
        return NextResponse.json({ error: 'Only Campus managers can process public expense requests' }, { status: 403 });
    }

    const { id } = await params;
    const body = await request.json();
    const { action, organisationId } = body;

    if (!['process', 'reject'].includes(action)) {
        return NextResponse.json({ error: 'Invalid action. Must be "process" or "reject".' }, { status: 400 });
    }

    try {
        const publicRequest = await prisma.publicExpenseRequest.findUnique({
            where: { id },
            include: { campusOrganisation: { select: { id: true, name: true } } },
        });

        if (!publicRequest) {
            return NextResponse.json({ error: 'Request not found' }, { status: 404 });
        }

        if (publicRequest.status !== 'PENDING') {
            return NextResponse.json({ error: 'This request has already been processed.' }, { status: 400 });
        }

        const adminCampusId = await resolveCampusAdminOrgId(session);

        if (!adminCampusId || publicRequest.campusOrganisationId !== adminCampusId) {
            return NextResponse.json({ error: 'You can only process requests for your own campus.' }, { status: 403 });
        }

        if (action === 'reject') {
            const declined = await prisma.publicExpenseRequest.updateMany({
                where: { id, status: 'PENDING' },
                data: { status: 'REJECTED', updatedAt: new Date() },
            });
            if (declined.count === 0) {
                return NextResponse.json({ error: 'This request has already been processed.' }, { status: 400 });
            }

            if (publicRequest.leaderPhone) {
                try {
                    const declinedSms = generatePublicExpenseLeaderDeclinedSms({
                        requesterName: publicRequest.requesterName,
                        amount: moneyToString(publicRequest.amount),
                        churchName: publicRequest.churchName,
                    });
                    sendSms({ to: publicRequest.leaderPhone, message: declinedSms }).catch((err) => {
                        console.error('[Notify] Declined SMS to leader failed:', err?.message || err);
                    });
                } catch (err) {
                    console.error('[Notify] Error sending declined SMS to leader:', err);
                }
            }

            return NextResponse.json({ success: true });
        }

        if (!organisationId) {
            return NextResponse.json({ error: 'An account must be selected to process this request.' }, { status: 400 });
        }

        const allowedDeptIds = await getDescendantOrganisationIds(adminCampusId);
        if (!allowedDeptIds.includes(organisationId)) {
            return NextResponse.json({ error: 'Selected account is not within your campus.' }, { status: 403 });
        }

        const selectedOrg = await prisma.organisation.findUnique({
            where: { id: organisationId },
            select: { level: true },
        });
        if (selectedOrg?.level !== 'COUNCIL') {
            return NextResponse.json({ error: 'Public requests must be processed against a bank account.' }, { status: 400 });
        }

        const requestAmountDec = toDecimal(publicRequest.amount);

        const description = `Public Request — Requester: ${publicRequest.requesterName} | Church: ${publicRequest.churchName} | Momo: ${publicRequest.momoName} (${publicRequest.momoNumber}) | ${publicRequest.description}`;

        const { weekNumber, year } = getCurrentWeek();

        // Funds check, request claim and withdrawal all happen under the account
        // lock. Claiming the request while it is still PENDING means two managers
        // processing it together cannot create two withdrawals.
        const outcome = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, organisationId);

            const balance = await getOrganisationApprovedBalance(organisationId, tx);
            const available = await getOrganisationAvailableBalance(organisationId, undefined, tx);
            if (!isPositive(available)) {
                return { error: 'The selected account has no available balance after pending requests. Choose another account.' };
            }
            if (gt(requestAmountDec, available)) {
                return { error: `Insufficient balance. The available balance after pending requests is ${formatNumber(moneyToString(available))}. The request amount is ${formatNumber(moneyToString(requestAmountDec))}.` };
            }

            const transaction = await tx.transaction.create({
                data: {
                    id: crypto.randomUUID(),
                    type: 'EXPENSE',
                    amount: toMoney2dp(publicRequest.amount),
                    amountInBase: toMoney2dp(publicRequest.amount),
                    description,
                    organisationId,
                    userId: session.user.id,
                    weekNumber,
                    year,
                    locked: false,
                    status: 'PENDING',
                    updatedAt: new Date(),
                },
                include: { organisation: { select: { id: true, name: true, level: true } },
                    currency: true,
                },
            });
            const claimed = await tx.publicExpenseRequest.updateMany({
                where: { id, status: 'PENDING' },
                data: { status: 'PROCESSED', transactionId: transaction.id, updatedAt: new Date() },
            });
            if (claimed.count === 0) throw new RequestAlreadyProcessed();
            return { transaction, balance };
        }, LOCK_TX).catch((error: unknown) => {
            if (error instanceof RequestAlreadyProcessed) return { error: 'This request has already been processed.', transaction: undefined };
            throw error;
        });
        if (outcome.transaction === undefined) {
            return NextResponse.json({ error: outcome.error }, { status: 400 });
        }
        const { transaction, balance } = outcome;

        if (publicRequest.leaderPhone) {
            try {
                const approvedSms = generatePublicExpenseLeaderApprovedSms({
                    requesterName: publicRequest.requesterName,
                    amount: moneyToString(publicRequest.amount),
                    churchName: publicRequest.churchName,
                });
                sendSms({ to: publicRequest.leaderPhone, message: approvedSms }).catch((err) => {
                    console.error('[Notify] Approved SMS to leader failed:', err?.message || err);
                });
            } catch (err) {
                console.error('[Notify] Error sending approved SMS to leader:', err);
            }
        }

        try {
            const holderPhones = await getHolderPhones(organisationId, transaction.organisation.level);
            if (holderPhones.length > 0) {
                const ref = `${publicRequest.requesterName}, ${publicRequest.churchName}: ${publicRequest.description}`;
                const holderSms = generateDebitAlertSms({
                    currency: 'GH\u20B5',
                    amount: formatNumber(moneyToString(requestAmountDec)),
                    organisationName: transaction.organisation.name || 'your church',
                    description: ref,
                    balance: formatNumber(moneyToString(balance.minus(requestAmountDec))),
                });
                for (const phone of holderPhones) {
                    sendSms({ to: phone, message: holderSms }).catch(() => {});
                }
            }
        } catch (err) {
            console.error('[Notify] SMS to account holders failed:', err);
        }

        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: 'CREATE',
                entityType: 'Transaction',
                entityId: transaction.id,
                afterData: transaction as any,
                description: `Created from public expense request ${id}`,
            },
        });

        try {
            const campusAdminRoles = await prisma.userRole.findMany({
                where: { role: 'CAMPUS_ADMIN', organisationId: adminCampusId },
                include: {
                    user: { select: { phone: true, email: true, name: true, archived: true } },
                },
            });

            const campusAdmins = campusAdminRoles
                .filter(ur => !ur.user.archived && ur.userId !== session.user.id)
                .reduce((acc: { phone: string | null; email: string; name: string | null }[], ur) => {
                    if (!acc.find(a => a.email === ur.user.email)) {
                        acc.push({ phone: ur.user.phone, email: ur.user.email, name: ur.user.name });
                    }
                    return acc;
                }, []);

            if (campusAdmins.length > 0) {
                const smsMessage = generatePendingApprovalRequestSms({
                    userName: session.user.name || 'Campus manager',
                    transactionType: 'expense',
                    currency: '',
                    amount: formatNumber(moneyToString(requestAmountDec)),
                    description,
                });

                for (const admin of campusAdmins) {
                    try {
                        if (admin.phone) {
                            sendSms({ to: admin.phone, message: smsMessage }).catch(() => {});
                        }
                    } catch (err) {
                        console.error('[Notify] Error notifying campus admin:', err);
                    }
                }
            }
        } catch (notifyError) {
            console.error('[Notify] Error in campus admin notification:', notifyError);
        }

        return NextResponse.json({ success: true, transactionId: transaction.id });
    } catch (error) {
        console.error('[PublicExpense] Error processing request:', error);
        return NextResponse.json({ error: 'Failed to process request. Please try again.' }, { status: 500 });
    }
}

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();
    if (!session) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });

    if (!hasCampusAdminAccess(session)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await params;

    try {
        const publicRequest = await prisma.publicExpenseRequest.findUnique({
            where: { id },
        });

        if (!publicRequest) return NextResponse.json({ error: 'Not found' }, { status: 404 });

        const adminCampusId = await resolveCampusAdminOrgId(session);

        if (!adminCampusId || publicRequest.campusOrganisationId !== adminCampusId) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }

        return NextResponse.json(publicRequest);
    } catch (error) {
        return NextResponse.json({ error: 'Failed to fetch request' }, { status: 500 });
    }
}
