import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { getApiSession } from '@/lib/auth';
import crypto from 'crypto';
import { getCurrentWeek, getWeekFromDate, formatNumber } from '@/lib/utils';
import { sendSms } from '@/lib/sms';
import { generatePendingApprovalRequestSms, generateCreditAlertSms, generateDebitAlertSms, generateAdminTransactionAlertSms } from '@/lib/sms-templates';
import { getDescendantOrganisationIds, hasOrganisationAccess } from '@/lib/organisations';
import { getUserBaseCurrency, convertToUserBaseCurrency } from '@/lib/currency-conversion';
import { formatTimeInExpenseWindowTimeZone, getExpenseWindowStatus } from '@/lib/expense-window';
import { getExpenseWindowForOrganisation } from '@/lib/expense-window-settings';
import { toDecimal, gt, isPositive, moneyToString, toMoney2dp } from '@/lib/money';
import { approvalFundsError, getOrganisationApprovedBalance, getOrganisationAvailableBalance } from '@/lib/balance';
import { getAccountOverdueReceipts } from '@/lib/receipt-compliance';
import { isRecordNotFound, lockAccount, LOCK_TX } from '@/lib/account-lock';
import { getHolderPhones } from '@/lib/account-holders';
import {
    assertMoneyBearingOrganisation,
    canRecordDeposit,
    hasAccountBalance,
    isExpenseWindowExempt,
} from '@/lib/org-model';
import { getAppCurrency } from '@/lib/currency';
import { statusWhere } from '@/lib/cancel-request';
import { getApprovalAdmins } from '@/lib/approval-admins';

// Force dynamic rendering - data is user/role specific
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const organisationId = searchParams.get('organisationId');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const exactOrganisation = searchParams.get('exactOrganisation') === 'true';
    const status = searchParams.get('status');

    // Pagination is opt-in via ?page. Without it the response stays a plain
    // array, so the approvals and reports pages are unaffected.
    //
    // Only the *list* is paged. Totals come from /api/transactions/summary,
    // which aggregates the whole scope and is deliberately left uncapped —
    // a page of rows must never change the reported balance.
    // Filtering must happen server-side once the list is paged — a client-side
    // filter would only ever search the rows already loaded.
    const typeFilter = searchParams.get('type');
    const search = (searchParams.get('search') || '').trim();

    const pageParam = searchParams.get('page');
    const paginate = pageParam !== null;
    const pageNum = Math.max(1, Number(pageParam) || 1);
    const pageSize = Math.min(Math.max(Number(searchParams.get('pageSize')) || 50, 1), 200);
    const skip = (pageNum - 1) * pageSize;
    // Export mode: returns all matching approved rows with no row-count cap.
    // Only admins may use this; leaders are already gated by scoped org access
    // but the flag is refused for them as a belt-and-braces guard.
    const ADMIN_ROLES = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];
    const isExport = searchParams.get('export') === 'true' && ADMIN_ROLES.includes(session.user.role);

    try {
        const whereClause: any = {};

        // Determine which organisation to use for filtering
        // For PENDING status queries (approvals page), use ALL user roles to show all pending transactions
        // For other queries, use the activeUserRole's organisation for context-specific filtering
        let filterOrganisationId = session.user.organisationId;
        let allOrganisationIds: string[] = [];
        
        if (status === 'PENDING' && session.user.role !== 'SUPERADMIN') {
            // For approvals, aggregate all organisations from all user roles
            const userRoles = await prisma.userRole.findMany({
                where: { 
                    userId: session.user.id,
                },
                select: { organisationId: true },
            });
            
            // Get descendants for each role's organisation
            for (const role of userRoles) {
                if (role.organisationId) {
                    const descendants = await getDescendantOrganisationIds(role.organisationId);
                    allOrganisationIds.push(...descendants);
                }
            }
            
            // Also include user's base organisation
            if (filterOrganisationId) {
                const baseDescendants = await getDescendantOrganisationIds(filterOrganisationId);
                allOrganisationIds.push(...baseDescendants);
            }
            
            // Remove duplicates
            allOrganisationIds = [...new Set(allOrganisationIds)];
        } else if (session.user.activeUserRole?.organisationId) {
            // For non-pending queries, use active role's organisation from session
            filterOrganisationId = session.user.activeUserRole.organisationId;
        }

        if (session.user.role !== 'SUPERADMIN') {
            if (!filterOrganisationId && allOrganisationIds.length === 0) {
                return new NextResponse('Forbidden', { status: 403 });
            }

            // Use aggregated organisations for pending queries, otherwise use standard filtering
            const allowedIds = allOrganisationIds.length > 0 
                ? allOrganisationIds 
                : (filterOrganisationId ? await getDescendantOrganisationIds(filterOrganisationId) : []);

            if (organisationId) {
                // If specific organisation requested, verify access
                if (!allowedIds.includes(organisationId)) {
                    return new NextResponse('Forbidden', { status: 403 });
                }
                // If exactOrganisation is true, only get transactions from that specific organisation
                if (exactOrganisation) {
                    whereClause.organisationId = organisationId;
                } else {
                    // Otherwise, get transactions from the organisation and all its descendants
                    const descendantIds = await getDescendantOrganisationIds(organisationId);
                    whereClause.organisationId = { in: descendantIds };
                }
            } else {
                // Otherwise, return transactions from all allowed organisations
                whereClause.organisationId = { in: allowedIds };
            }
        } else if (organisationId) {
            // Superadmin can specify exact or hierarchical filtering
            if (exactOrganisation) {
                whereClause.organisationId = organisationId;
            } else {
                const descendantIds = await getDescendantOrganisationIds(organisationId);
                whereClause.organisationId = { in: descendantIds };
            }
        }

        if (typeFilter === 'INCOME' || typeFilter === 'EXPENSE') {
            whereClause.type = typeFilter;
        }

        if (search) {
            whereClause.OR = [
                { description: { contains: search, mode: 'insensitive' } },
                { organisation: { name: { contains: search, mode: 'insensitive' } } },
                { user: { name: { contains: search, mode: 'insensitive' } } },
            ];
        }

        // Add date filtering
        if (startDate || endDate) {
            whereClause.createdAt = {};
            if (startDate) {
                const start = new Date(startDate);
                start.setHours(0, 0, 0, 0);
                whereClause.createdAt.gte = start;
            }
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                whereClause.createdAt.lte = end;
            }
        }

        // Add status filtering
        if (status) {
            Object.assign(whereClause, statusWhere(status));
        }

        const transactions = await prisma.transaction.findMany({
            where: whereClause,
            include: { organisation: {
                    select: {
                        id: true,
                        name: true,
                        level: true,
                    },
                },
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
                currency: {
                    select: {
                        id: true,
                        code: true,
                        name: true,
                        symbol: true,
                        isBase: true,
                    },
                },
                receiptWaivedByUser: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
                files: {
                    select: {
                        id: true,
                        fileName: true,
                        fileUrl: true,
                        fileMime: true,
                        fileSize: true,
                        uploadedAt: true,
                        uploadedBy: true,
                        uploader: { select: { id: true, name: true, email: true } },
                    },
                },
            },
            orderBy: [
                { createdAt: 'desc' },
                // Stable tiebreak — without it, rows sharing a timestamp can
                // reshuffle between pages and be shown twice or skipped.
                { id: 'desc' },
            ],
            skip: paginate ? skip : 0,
            // Export mode (admin-only) lifts the cap. Unpaginated callers keep
            // the historical 500-row cap so the approvals page stays fast.
            take: isExport ? undefined : (paginate ? pageSize : 500),
        });

        /**
         * Balance carried into this page.
         *
         * The running-balance column accumulates upward from the oldest row on
         * screen, so a page needs to know what came before it. Computed as the
         * net of every APPROVED entry older than the page's oldest row — an
         * aggregate over the same scope, never a sum of the fetched rows.
         */
        const computeOpeningBalance = async (rows: { id: string; createdAt: Date }[]): Promise<string> => {
            const oldest = rows[rows.length - 1];
            if (!oldest) return '0';

            // Compare on the FULL sort key, not createdAt alone. Transactions
            // are commonly backdated to midnight from the date picker, so many
            // share a timestamp — 51 such collisions on one account. A plain
            // `createdAt <` dropped every same-timestamp sibling and the pages
            // stopped chaining, leaving the running balance visibly wrong.
            const idsInScope = whereClause.organisationId;
            const scopeFilter = idsInScope
                ? Prisma.sql`AND "organisationId" ${typeof idsInScope === 'string'
                    ? Prisma.sql`= ${idsInScope}`
                    : Prisma.sql`IN (${Prisma.join(idsInScope.in as string[])})`}`
                : Prisma.empty;

            const [row] = await prisma.$queryRaw<Array<{ net: Prisma.Decimal | null }>>`
                SELECT COALESCE(SUM(
                    CASE WHEN type = 'INCOME' THEN COALESCE("amountInBase", amount)
                         ELSE -COALESCE("amountInBase", amount) END
                ), 0) AS net
                FROM "Transaction"
                WHERE status = 'APPROVED'
                  AND ("createdAt", id) < (${oldest.createdAt}, ${oldest.id})
                  ${scopeFilter}
            `;
            return new Prisma.Decimal(row?.net ?? 0).toFixed(2);
        };

        // Get user's base currency and exchange rates
        const userBaseCurrency = await getUserBaseCurrency(session.user.id);

        if (!userBaseCurrency) {
            if (paginate) {
                return NextResponse.json({
                    items: transactions,
                    total: await prisma.transaction.count({ where: whereClause }),
                    page: pageNum,
                    pageSize,
                    openingBalance: await computeOpeningBalance(transactions),
                });
            }
            return NextResponse.json(transactions);
        }

        const exchangeRates = await prisma.exchangeRate.findMany({
            include: {
                fromCurrency: true,
                toCurrency: true,
            },
        });

        // Add converted amount to each transaction. Compute in Decimal,
        // serialize to an exact string so the client receives full precision.
        const transactionsWithConversion = transactions.map(tx => {
            const currencyId = tx.currencyId || userBaseCurrency.id;
            const convertedAmount = convertToUserBaseCurrency(
                tx.amount as any,
                currencyId,
                userBaseCurrency.id,
                exchangeRates
            );

            return {
                ...tx,
                amountInBase: moneyToString(convertedAmount),
            };
        });

        if (paginate) {
            return NextResponse.json({
                items: transactionsWithConversion,
                total: await prisma.transaction.count({ where: whereClause }),
                page: pageNum,
                pageSize,
                openingBalance: await computeOpeningBalance(transactions),
            });
        }

        return NextResponse.json(transactionsWithConversion);
    } catch (error) {
        return new NextResponse(JSON.stringify({ error: error instanceof Error ? error.message : 'Internal Error' }), { 
            status: 500,
            headers: { 'Content-Type': 'application/json' }
        });
    }
}

export async function POST(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const body = await request.json();
        const { type, amount, description, organisationId, date, clientTransactionId } = body;
        
        // If a custom date is provided, compute week number from that date
        // Otherwise use current week
        let weekNumber: number;
        let year: number;
        let transactionDate: Date | undefined;
        if (date) {
            transactionDate = new Date(date);
            const weekInfo = getWeekFromDate(transactionDate);
            weekNumber = weekInfo.weekNumber;
            year = weekInfo.year;
        } else {
            const weekInfo = getCurrentWeek();
            weekNumber = weekInfo.weekNumber;
            year = weekInfo.year;
        }

        // Validate clientTransactionId format before hitting the DB.
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (clientTransactionId && !UUID_RE.test(String(clientTransactionId))) {
            return NextResponse.json({ error: 'Invalid clientTransactionId' }, { status: 400 });
        }

        // Early-return for idempotent retries — before any validation so a
        // successful first request is never re-blocked by a re-submitted
        // balance/window check, and so the audit log and SMS fire only once.
        if (clientTransactionId) {
            const existing = await prisma.transaction.findUnique({
                where: { clientTransactionId },
                include: { organisation: true, currency: true },
            });
            if (existing) {
                let newBalance: string | undefined;
                let balanceCurrency: { code: string; symbol: string } | undefined;
                try {
                    const bal = await getOrganisationApprovedBalance(existing.organisationId);
                    newBalance = moneyToString(bal);
                    const org = await prisma.organisation.findUnique({
                        where: { id: existing.organisationId },
                        include: { organisationBaseCurrency: { include: { currency: true } } },
                    });
                    if (org?.organisationBaseCurrency?.currency) {
                        balanceCurrency = {
                            code: org.organisationBaseCurrency.currency.code,
                            symbol: org.organisationBaseCurrency.currency.symbol,
                        };
                    }
                } catch { /* balance lookup is best-effort */ }
                return NextResponse.json({ ...existing, newBalance, currency: balanceCurrency });
            }
        }

        // Validate that the user can create transaction for this organisation
        const canAccess = await hasOrganisationAccess(session.user, organisationId);
        if (!canAccess) {
            return new NextResponse('Unauthorized', { status: 403 });
        }

        // Determine if this is a leader role (time-restricted) or admin
        const leaderRoles = ['DENOMINATION_LEADER', 'OVERSIGHT_LEADER', 'CAMPUS_LEADER', 'STREAM_LEADER', 'COUNCIL_LEADER'];
        const isLeader = leaderRoles.includes(session.user.role);

        // Money only on Accounts; load org early for account-type rules.
        const organisation = await prisma.organisation.findUnique({
            where: { id: organisationId },
            select: {
                level: true,
                id: true,
                name: true,
                accountType: true,
                parent: {
                    select: {
                        id: true,
                        level: true,
                        parent: {
                            select: {
                                id: true,
                                level: true,
                                parent: { select: { id: true, level: true } },
                            },
                        },
                    },
                },
            },
        });

        if (!organisation) {
            return NextResponse.json({ error: 'Church not found' }, { status: 404 });
        }

        const moneyError = assertMoneyBearingOrganisation(organisation.level);
        if (moneyError) {
            return NextResponse.json({ error: moneyError }, { status: 400 });
        }

        if (type === 'INCOME' && !canRecordDeposit(organisation.accountType)) {
            return NextResponse.json(
                { error: 'Special project accounts do not accept deposits. Record withdrawals only.' },
                { status: 400 }
            );
        }

        // While the account has an approved withdrawal more than 24 hours old
        // with no uploaded receipt, none of its holders can submit new requests.
        if (isLeader) {
            const overdueApprovals = await getAccountOverdueReceipts(organisationId, session.user.id);

            if (overdueApprovals.length > 0) {
                const list = overdueApprovals
                    .map((t) => `"${t.description}" (${moneyToString(toDecimal(t.amount))}${t.requestedBy.id === session.user.id ? '' : `, requested by ${t.requestedBy.name || 'another holder'}`})`)
                    .join(', ');

                return NextResponse.json(
                    {
                        error: `This account has ${overdueApprovals.length} approved expense request${overdueApprovals.length > 1 ? 's' : ''} older than 24 hours without an uploaded receipt: ${list}. Please upload the receipt(s) before making new requests.`,
                        overdueReceiptTransactionIds: overdueApprovals.map((t) => t.id),
                    },
                    { status: 400 }
                );
            }
        }

        // Expense time window, set per campus: leaders only, and never for special projects.
        if (type === 'EXPENSE' && isLeader && !isExpenseWindowExempt(organisation.accountType)) {
            const expenseWindow = getExpenseWindowStatus(new Date(), await getExpenseWindowForOrganisation(organisation.id));

            if (!expenseWindow.isOpen) {
                return NextResponse.json(
                    {
                        error: expenseWindow.isSunday
                            ? `Withdrawal requests are not accepted on Sundays. Please try again Monday from ${expenseWindow.openLabel}.`
                            : `Withdrawal requests can only be made between ${expenseWindow.timeRange}. Actual time is ${formatTimeInExpenseWindowTimeZone(expenseWindow.now)}`,
                    },
                    { status: 400 }
                );
            }
        }

        // App is GHS-only — amounts are already in Ghana Cedis.
        const ghs = await getAppCurrency();
        const amountDec = toDecimal(amount);
        const amountToPersist = toMoney2dp(amountDec);
        const amountInBase = amountToPersist;

        // All roles except SUPERADMIN require approval for EXPENSE transactions
        // All INCOME transactions are auto-approved (no approval needed)
        const isSuperAdmin = session.user.role === 'SUPERADMIN';
        const isIncomeTransaction = type === 'INCOME';
        const needsApproval = !isSuperAdmin && !isIncomeTransaction;
        
        // Account holders can only create withdrawal requests, not deposits
        if (isLeader && type === 'INCOME') {
            return new NextResponse('You cannot record deposits. Please contact a manager.', { status: 403 });
        }

        const createData = {
            id: crypto.randomUUID(),
            type,
            amount: amountToPersist,
            currencyId: ghs.id,
            exchangeRate: null,
            amountInBase,
            description,
            organisationId,
            userId: session.user.id,
            weekNumber,
            year,
            locked: false,
            ...(transactionDate ? { createdAt: transactionDate } : {}),
            updatedAt: new Date(),
            status: (needsApproval ? 'PENDING' : 'APPROVED') as 'PENDING' | 'APPROVED',
            approvedBy: needsApproval ? null : session.user.id,
            approvedAt: needsApproval ? null : new Date(),
            ...(clientTransactionId ? { clientTransactionId } : {}),
        };

        // The balance check and the insert run under one account lock. Holders of
        // a joint account can submit at the same moment; the second request waits
        // here and then sees the first as pending, so together they cannot exceed
        // the balance.
        const outcome = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, organisationId);

            // A retry that raced its original gets here once the original has
            // committed. Return that row rather than checking funds against it.
            if (clientTransactionId) {
                const existing = await tx.transaction.findUnique({
                    where: { clientTransactionId },
                    include: { organisation: true, currency: true },
                });
                if (existing) return { replay: existing };
            }

            // Operating accounts only: special projects have no spendable balance.
            // Available balance is approved minus everything already pending.
            if (type === 'EXPENSE' && hasAccountBalance(organisation.accountType)) {
                const availableBalance = await getOrganisationAvailableBalance(organisationId, undefined, tx);

                if (!isPositive(availableBalance)) {
                    return { error: 'This account does not have sufficient balance. Withdrawal requests cannot be made when the balance is fully committed.' };
                }

                if (gt(amountDec, availableBalance)) {
                    return { error: `Insufficient balance. The available balance after pending requests is ${moneyToString(availableBalance)}. You cannot request more than this amount.` };
                }
            }

            const include = { organisation: true, currency: true } as const;
            return {
                created: await (clientTransactionId
                    ? tx.transaction.upsert({ where: { clientTransactionId }, update: {}, create: createData, include })
                    : tx.transaction.create({ data: createData, include })),
            };
        }, LOCK_TX);

        if (outcome.error !== undefined) {
            return NextResponse.json({ error: outcome.error }, { status: 400 });
        }
        if (outcome.replay) {
            // Already audited and announced by the original request.
            const balance = await getOrganisationApprovedBalance(outcome.replay.organisationId);
            return NextResponse.json({ ...outcome.replay, newBalance: moneyToString(balance) });
        }
        const transaction = outcome.created;

        // Create Audit Log
        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: 'CREATE',
                entityType: 'Transaction',
                entityId: transaction.id,
                afterData: transaction as any,
            },
        });

        // Send SMS to campus admins if this is a pending transaction (created by leader or admin)
        if (transaction.status === 'PENDING') {
            try {
                const campusAdmins = await getApprovalAdmins(transaction.organisationId);

                // Send SMS and email to all campus admins
                if (campusAdmins.length > 0) {
                    const currencySymbol = transaction.currency?.symbol || '$';
                    const smsMessage = await generatePendingApprovalRequestSms({
                        userName: session.user.name || 'A user',
                        transactionType: type.toLowerCase(),
                        currency: currencySymbol,
                        amount: formatNumber(amount),
                        description: description,
                    });
                    
                    console.log(`[SMS] Sending pending approval SMS to ${campusAdmins.length} campus admin(s)`);
                    
                    for (const admin of campusAdmins) {
                        try {
                            if (admin.phone) {
                                const sent = await sendSms({ to: admin.phone, message: smsMessage }).catch(() => false);
                                console.log(`[SMS] Sent to ${admin.phone}: ${sent ? 'SUCCESS' : 'FAILED'}`);
                            }
                        } catch (err) {
                            console.error(`[SMS] Error sending to ${admin.email}:`, err);
                        }
                    }
                } else {
                    console.log('[SMS] No campus admins with phone numbers found for approval notification');
                }
            } catch (smsError) {
                // Don't fail the request if SMS fails
                console.error('[SMS] Error in approval notification block:', smsError);
            }
        }

        // Send CREDIT/DEBIT ALERT to organisation leaders when auto-approved transaction is created (SUPERADMIN only)
        if (transaction.status === 'APPROVED') {
            try {
                const alertType = type === 'INCOME' ? 'CREDIT' : 'DEBIT';
                console.log(`[SMS] Processing ${alertType} alert for ${type.toLowerCase()} transaction in ${transaction.organisation.name}`);
                
                // Every holder is alerted, each number once.
                const holderPhones = await getHolderPhones(transaction.organisationId, transaction.organisation.level);

                // Compute shared balance + formatted values once, reused for both the
                // account-owner alert and the acting-admin confirmation below.
                const balance = await getOrganisationApprovedBalance(transaction.organisationId);
                const currencySymbol = transaction.currency?.symbol || '₵';
                const descText = description || (type === 'INCOME' ? 'Income' : 'Expense');
                const descShort = descText.substring(0, 40) + (descText.length > 40 ? '...' : '');
                const amtStr = formatNumber(moneyToString(amount));
                const balStr = formatNumber(moneyToString(balance));
                const deptName = transaction.organisation.name;

                // Track phones already alerted so the admin doesn't get a duplicate
                // message when they are also the organisation leader.
                const notifiedPhones = new Set<string>();

                // 1) Alert the account owner (organisation leader) being credited/debited
                if (holderPhones.length > 0) {
                    // Generate appropriate alert message based on transaction type
                    let smsMessage: string;
                    if (type === 'INCOME') {
                        smsMessage = await generateCreditAlertSms({
                            currency: currencySymbol,
                            amount: amtStr,
                            organisationName: deptName,
                            description: descShort,
                            balance: balStr,
                        });
                    } else {
                        smsMessage = await generateDebitAlertSms({
                            currency: currencySymbol,
                            amount: amtStr,
                            organisationName: deptName,
                            description: descShort,
                            balance: balStr,
                        });
                    }

                    console.log(`[SMS] Sending ${alertType} alert to ${holderPhones.length} holder(s): ${smsMessage}`);

                    for (const phone of holderPhones) {
                        const sent = await sendSms({ to: phone, message: smsMessage }).catch(() => false);
                        console.log(`[SMS] ${alertType} alert to ${phone}: ${sent ? 'SUCCESS' : 'FAILED'}`);
                        notifiedPhones.add(phone);
                    }
                } else {
                    console.log(`[SMS] No holders with phone numbers found for ${alertType} alert`);
                }

                // 2) Alert the admin who performed the crediting/debiting (confirmation)
                try {
                    const actingAdmin = await prisma.user.findUnique({
                        where: { id: session.user.id },
                        select: { phone: true },
                    });

                    if (actingAdmin?.phone && !notifiedPhones.has(actingAdmin.phone)) {
                        const adminMessage = await generateAdminTransactionAlertSms({
                            transactionType: type,
                            currency: currencySymbol,
                            amount: amtStr,
                            organisationName: deptName,
                            description: descShort,
                            balance: balStr,
                        });
                        const sent = await sendSms({ to: actingAdmin.phone, message: adminMessage }).catch(() => false);
                        console.log(`[SMS] ${alertType} confirmation to admin ${actingAdmin.phone}: ${sent ? 'SUCCESS' : 'FAILED'}`);
                    } else if (actingAdmin?.phone) {
                        console.log(`[SMS] Admin ${actingAdmin.phone} already alerted as leader; skipping duplicate ${alertType} confirmation`);
                    } else {
                        console.log(`[SMS] Acting admin has no phone number; skipping ${alertType} confirmation`);
                    }
                } catch (adminSmsError) {
                    console.error(`[SMS] Error sending ${alertType} confirmation to admin:`, adminSmsError);
                }
            } catch (smsError) {
                // Don't fail the request if SMS fails
                console.error('[SMS] Error in transaction alert block:', smsError);
            }
        }

        // Calculate new balance for the organisation (exact, in Decimal)
        let newBalance: string | null = null;
        let balanceCurrency: { code: string; symbol: string } | null = null;

        try {
            const balance = await getOrganisationApprovedBalance(transaction.organisationId);
            newBalance = moneyToString(balance);

            // Get currency from organisation's base currency
            const dept = await prisma.organisation.findUnique({
                where: { id: transaction.organisationId },
                include: { 
                    organisationBaseCurrency: {
                        include: { currency: true }
                    }
                },
            });
            if (dept?.organisationBaseCurrency?.currency) {
                balanceCurrency = {
                    code: dept.organisationBaseCurrency.currency.code,
                    symbol: dept.organisationBaseCurrency.currency.symbol,
                };
            }
        } catch (balanceError) {
            console.error('[Balance] Error calculating new balance:', balanceError);
        }

        return NextResponse.json({
            ...transaction,
            newBalance,
            currency: balanceCurrency,
        });
    } catch (error) {
        return new NextResponse('Internal Error', { status: 500 });
    }
}

export async function PUT(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const body = await request.json();
        const { id, type, amount, description, organisationId } = body;

        const transaction = await prisma.transaction.findUnique({
            where: { id },
        });

        if (!transaction) {
            return new NextResponse('Not Found', { status: 404 });
        }

        // Leaders cannot edit transactions at all
        const leaderRolesCheck = ['DENOMINATION_LEADER', 'OVERSIGHT_LEADER', 'CAMPUS_LEADER', 'STREAM_LEADER', 'COUNCIL_LEADER'];
        if (leaderRolesCheck.includes(session.user.role)) {
            return new NextResponse('Leaders are not permitted to edit transactions', { status: 403 });
        }

        // Check permissions
        const canAccess = await hasOrganisationAccess(session.user, transaction.organisationId);
        if (!canAccess) {
            return new NextResponse('Forbidden', { status: 403 });
        }

        // Check locking
        if (transaction.locked) { // Check DB flag
            if (session.user.role !== 'SUPERADMIN') {
                return new NextResponse('Transaction is locked', { status: 400 });
            }
        }

        // Check if the week is logically locked
        const { isWeekLocked } = await import('@/lib/utils');
        if (isWeekLocked(transaction.weekNumber, transaction.year)) {
            // Only oversight admin and above can edit past-week transactions
            const oversightAndAboveRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN'];
            if (!oversightAndAboveRoles.includes(session.user.role)) {
                return new NextResponse('Week is locked. Only Oversight Admin and above can edit past-week transactions.', { status: 400 });
            }
        }

        const ghs = await getAppCurrency();
        const amountToPersist = toMoney2dp(toDecimal(amount));

        const updatedTransaction = await prisma.transaction.update({
            where: { id },
            data: {
                type,
                amount: amountToPersist,
                description,
                organisationId,
                currencyId: ghs.id,
                exchangeRate: null,
                amountInBase: amountToPersist,
                updatedAt: new Date(),
            },
            include: { organisation: true,
                currency: true,
            },
        });

        // Audit Log
        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: 'UPDATE',
                entityType: 'Transaction',
                entityId: transaction.id,
                beforeData: transaction as any,
                afterData: updatedTransaction as any,
            },
        });

        return NextResponse.json(updatedTransaction);
    } catch (error) {
        return new NextResponse('Internal Error', { status: 500 });
    }
}

export async function DELETE(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const { searchParams } = new URL(request.url);
        const id = searchParams.get('id');

        if (!id) {
            return new NextResponse('Missing ID', { status: 400 });
        }

        const transaction = await prisma.transaction.findUnique({
            where: { id },
        });

        if (!transaction) {
            return new NextResponse('Not Found', { status: 404 });
        }

        // Check permissions
        const canAccess = await hasOrganisationAccess(session.user, transaction.organisationId);
        if (!canAccess) {
            return new NextResponse('Forbidden', { status: 403 });
        }

        // Check locking
        if (transaction.locked) {
            if (session.user.role !== 'SUPERADMIN') {
                return new NextResponse('Transaction is locked', { status: 400 });
            }
        }

        const { isWeekLocked: isWeekLockedFn } = await import('@/lib/utils');
        if (isWeekLockedFn(transaction.weekNumber, transaction.year)) {
            const oversightAndAboveRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN'];
            if (!oversightAndAboveRoles.includes(session.user.role)) {
                return new NextResponse('Week is locked. Only Oversight Admin and above can delete past-week transactions.', { status: 400 });
            }
        }

        await prisma.transaction.delete({
            where: { id },
        });

        // Audit Log
        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: 'DELETE',
                entityType: 'Transaction',
                entityId: transaction.id,
                beforeData: transaction as any,
            },
        });

        return NextResponse.json({ success: true });
    } catch (error) {
        return new NextResponse('Internal Error', { status: 500 });
    }
}

export async function PATCH(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const body = await request.json();
        const { id, action, rejectionReason } = body;

        if (!['approve', 'reject'].includes(action)) {
            return new NextResponse('Invalid action', { status: 400 });
        }

        const transaction = await prisma.transaction.findUnique({
            where: { id },
            include: {
                user: { select: { name: true, email: true } },
                organisation: { select: { name: true, accountType: true } },
                currency: { select: { code: true, symbol: true } },
            },
        });

        if (!transaction) {
            return new NextResponse('Not Found', { status: 404 });
        }

        // Only admins can approve/reject
        const adminRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];
        if (!adminRoles.includes(session.user.role)) {
            return new NextResponse('Only admins can approve/reject transactions', { status: 403 });
        }

        // Check permissions
        const canAccess = await hasOrganisationAccess(session.user, transaction.organisationId);
        if (!canAccess) {
            return new NextResponse('Forbidden', { status: 403 });
        }

        // Check if already processed
        if (transaction.status !== 'PENDING') {
            return new NextResponse('Transaction already processed', { status: 400 });
        }

        // Check funds and approve under one account lock, and only while the
        // request is still pending, so simultaneous decisions cannot overdraw
        // the account or overwrite each other.
        const outcome = await prisma.$transaction(async (tx) => {
            await lockAccount(tx, transaction.organisationId);
            if (action === 'approve' && transaction.type === 'EXPENSE' && hasAccountBalance(transaction.organisation.accountType)) {
                const fundsError = await approvalFundsError(tx, transaction, toDecimal(transaction.amount));
                if (fundsError) return { error: fundsError };
            }
            const updated = await tx.transaction.update({
                where: { id, status: 'PENDING' },
                data: {
                    status: action === 'approve' ? 'APPROVED' : 'REJECTED',
                    approvedBy: action === 'approve' ? session.user.id : null,
                    approvedAt: action === 'approve' ? new Date() : null,
                    rejectedBy: action === 'reject' ? session.user.id : null,
                    rejectedAt: action === 'reject' ? new Date() : null,
                    rejectionReason: action === 'reject' ? rejectionReason : null,
                    updatedAt: new Date(),
                },
                include: { organisation: true,
                    currency: true,
                },
            });
            return { updated };
        }, LOCK_TX).catch((error: unknown) => {
            if (isRecordNotFound(error)) return { error: 'Transaction already processed', updated: undefined };
            throw error;
        });
        if (outcome.updated === undefined) {
            return NextResponse.json({ error: outcome.error }, { status: 400 });
        }
        const updatedTransaction = outcome.updated;

        // Audit Log
        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: action === 'approve' ? 'APPROVE' : 'REJECT',
                entityType: 'Transaction',
                entityId: transaction.id,
                beforeData: transaction as any,
                afterData: updatedTransaction as any,
            },
        });

        return NextResponse.json(updatedTransaction);
    } catch (error) {
        return new NextResponse('Internal Error', { status: 500 });
    }
}
