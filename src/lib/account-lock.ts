// Serialises balance-changing work on one account.
//
// Reading a balance and then writing against it is only safe if nothing else
// writes in between. Holding the account's row lock for both steps makes a
// second request wait, then read a balance that includes the first.
import type { Prisma } from '@prisma/client';
import type { prisma } from '@/lib/prisma';

export type Db = Prisma.TransactionClient | typeof prisma;

/** Options for transactions that take an account lock: allow for a short queue on one account. */
export const LOCK_TX = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * Lock accounts until the surrounding transaction ends. Must be called inside
 * `prisma.$transaction`, before the balance is read.
 *
 * FOR UPDATE also holds back inserts of transactions on the account from code
 * that takes no lock, because their foreign-key check needs the same row.
 * Several accounts are locked in id order so two callers cannot deadlock.
 */
export async function lockAccount(tx: Db, ...accountIds: string[]): Promise<void> {
    for (const id of [...new Set(accountIds)].sort()) {
        await tx.$queryRaw`SELECT id FROM "Organisation" WHERE id = ${id} FOR UPDATE`;
    }
}

/** Prisma's "no row matched" error: a conditional update lost its race. */
export function isRecordNotFound(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025';
}
