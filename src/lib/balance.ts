// Server-only balance computations. Always uses Decimal arithmetic; never
// coerces transaction amounts through JS Number.
import { prisma } from '@/lib/prisma';
import { gt, isPositive, moneyToString, sumDecimals, toDecimal, type Money } from '@/lib/money';
import { getDescendantOrganisationIds } from '@/lib/organisations';
import type { Db } from '@/lib/account-lock';

interface BalanceParts {
    income: Money;
    expense: Money;
    balance: Money;
}

/**
 * Compute the APPROVED balance for a organisation.
 *
 * @param organisationId The organisation to compute for.
 * @param includeDescendants If false, only transactions on this exact
 *   organisation are summed. If true, descendants are included.
 *
 * @param db Pass the transaction client when the account is locked, so the
 *   balance is read under that lock.
 *
 * Uses each transaction's `amountInBase` when present, otherwise falls back
 * to `amount`. With a single-currency setup these are equivalent.
 */
export async function getOrganisationBalance(
    organisationId: string,
    includeDescendants: boolean = false,
    db: Db = prisma,
): Promise<BalanceParts> {
    const organisationIds = includeDescendants
        ? await getDescendantOrganisationIds(organisationId)
        : [organisationId];

    const transactions = await db.transaction.findMany({
        where: {
            organisationId: { in: organisationIds },
            status: 'APPROVED',
        },
        select: {
            type: true,
            amount: true,
            amountInBase: true,
        },
    });

    const incomeAmounts = transactions
        .filter(t => t.type === 'INCOME')
        .map(t => t.amountInBase ?? t.amount);
    const expenseAmounts = transactions
        .filter(t => t.type === 'EXPENSE')
        .map(t => t.amountInBase ?? t.amount);

    const income = sumDecimals(incomeAmounts);
    const expense = sumDecimals(expenseAmounts);
    const balance = income.minus(expense);

    return { income, expense, balance };
}

/**
 * Convenience: returns just the balance Decimal for the exact organisation
 * (no descendants). This is the value that expense-request validation must
 * compare against.
 */
export async function getOrganisationApprovedBalance(organisationId: string, db: Db = prisma): Promise<Money> {
    const { balance } = await getOrganisationBalance(organisationId, false, db);
    return balance;
}

/**
 * Returns the spendable balance: approved balance minus the sum of all PENDING
 * expense requests. Use this for validation instead of the approved balance so
 * that two simultaneous pending requests cannot together exceed the balance and
 * both get approved.
 *
 * @param excludeTransactionId When called at approval time, pass the id of the
 *   transaction being approved so it is not counted against itself.
 */
export async function getOrganisationAvailableBalance(
    organisationId: string,
    excludeTransactionId?: string,
    db: Db = prisma,
): Promise<Money> {
    const approved = await getOrganisationApprovedBalance(organisationId, db);

    const pendingExpenses = await db.transaction.findMany({
        where: {
            organisationId,
            status: 'PENDING',
            type: 'EXPENSE',
            ...(excludeTransactionId ? { id: { not: excludeTransactionId } } : {}),
        },
        select: { amount: true, amountInBase: true },
    });

    const committed = sumDecimals(pendingExpenses.map(t => t.amountInBase ?? t.amount));
    return approved.minus(committed);
}

/**
 * Why a withdrawal cannot be approved against the account's available balance,
 * or null when it can. Call with the account locked, on the same client.
 */
export async function approvalFundsError(
    db: Db,
    tx: { id: string; organisationId: string },
    amount: Money,
): Promise<string | null> {
    const available = await getOrganisationAvailableBalance(tx.organisationId, tx.id, db);
    if (!isPositive(available)) {
        return 'Insufficient balance. This account has no remaining balance after accounting for other pending requests.';
    }
    if (gt(amount, available)) {
        return `Insufficient balance. Available after other pending requests: ${moneyToString(available)}. This withdrawal is ${moneyToString(amount)}.`;
    }
    return null;
}

export { toDecimal };
