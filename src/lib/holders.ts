/**
 * Pure helpers for showing who holds an account. An account may have several
 * holders, all equal: there is no primary one.
 *
 * Keep this module free of runtime @prisma/client imports so client components
 * can use it. Server-side lookups live in lib/account-holders.ts.
 */

interface RoleRow<U> {
    role?: string | null;
    user?: U | null;
}

interface NamedUser {
    name?: string | null;
    email?: string | null;
}

/** A holder or leader as the organisation API returns them. */
export interface Leader extends NamedUser {
    id: string;
    image?: string | null;
}

/** Every holder (or leader, for a church) on an organisation, one entry per person. */
export function holdersFrom<U extends { id: string }>(userRoles: RoleRow<U>[] | null | undefined): U[] {
    const byId = new Map<string, U>();
    for (const { role, user } of userRoles ?? []) {
        if (user && role?.endsWith('_LEADER') && !byId.has(user.id)) byId.set(user.id, user);
    }
    return [...byId.values()];
}

/** "Ama", "Ama and Kofi", "Ama, Kofi and Esi", or "Ama, Kofi and 2 others". Empty when nobody holds it. */
export function formatHolderNames(holders: NamedUser[], max = 3): string {
    const names = holders.map(h => h.name || h.email || 'Unknown');
    if (names.length <= 1) return names[0] ?? '';
    if (names.length <= max) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    const shown = names.slice(0, max - 1);
    return `${shown.join(', ')} and ${names.length - shown.length} others`;
}

/** The people to message, keeping one entry per phone number. `normalise` makes 024… and 23324… compare equal. */
export function uniquePhones(
    holders: { phone?: string | null }[],
    normalise: (phone: string) => string = p => p.trim(),
): string[] {
    const byNumber = new Map<string, string>();
    for (const { phone } of holders) {
        if (!phone?.trim()) continue;
        const key = normalise(phone);
        if (!byNumber.has(key)) byNumber.set(key, phone);
    }
    return [...byNumber.values()];
}

/** Who holds an account, worded for the person looking at it. */
export function describeHolding(holders: ({ id: string } & NamedUser)[], viewerId?: string | null): string {
    if (holders.length === 0) return 'No holder assigned yet.';
    const others = holders.filter(h => h.id !== viewerId);
    if (others.length === holders.length) return `Held by ${formatHolderNames(holders)}`;
    return others.length ? `You hold this account with ${formatHolderNames(others)}.` : 'You hold this account.';
}
