import {
    BarChart2, Building2, ClipboardList, Home, Inbox, PlusCircle, Receipt,
    Settings, TrendingUp, Users, Wallet, type LucideIcon,
} from 'lucide-react';
import type { Permissions } from '@/hooks/usePermissions';

/**
 * The app's navigation, as data. The desktop sidebar, mobile bottom tab bar,
 * mobile More modal, and ⌘K palette all read this list, so who can see an
 * item is declared once and cannot drift.
 */

export type NavArea = 'home' | 'money' | 'people' | 'insight';

/** Live counts the shell fetches from /api/pending-counts. */
export type NavBadgeKey = 'approvals' | 'transactions' | 'publicRequests';

export interface NavItem {
    name: string;
    /** Concise single-word label used in the mobile bottom tab bar. */
    shortName?: string;
    href: string;
    icon: LucideIcon;
    area: NavArea;
    /** Visible when this returns true. Omitted = everyone signed in. */
    show?: (p: Permissions) => boolean;
    badge?: NavBadgeKey;
    /** Extra words the palette matches on. */
    keywords?: string[];
    /** Treat only an exact path match as active (e.g. /dashboard). */
    exact?: boolean;
}

export interface NavGroup {
    label: string | null;
    items: NavItem[];
}

export const NAV: NavGroup[] = [
    {
        label: null,
        items: [
            { name: 'Home', shortName: 'Home', href: '/dashboard', icon: Home, area: 'home', exact: true, keywords: ['dashboard', 'overview'] },
            {
                name: 'Request withdrawal', shortName: 'Withdraw', href: '/transactions?new=expense', icon: PlusCircle, area: 'money',
                show: p => !p.isSuperAdmin && !!p.isLeader, keywords: ['expense', 'new', 'withdraw'],
            },
            { name: 'Transaction history', shortName: 'History', href: '/transactions', icon: Receipt, area: 'money', exact: true, badge: 'transactions', keywords: ['ledger', 'deposits', 'withdrawals', 'statement'] },
        ],
    },
    {
        label: 'Management',
        items: [
            { name: 'Approvals', shortName: 'Approvals', href: '/approvals', icon: ClipboardList, area: 'money', show: p => p.canApprove, badge: 'approvals', keywords: ['pending', 'review', 'queue', 'decline'] },
            { name: 'Public requests', shortName: 'Public', href: '/public-requests', icon: Inbox, area: 'money', show: p => p.role === 'CAMPUS_ADMIN', badge: 'publicRequests', keywords: ['form', 'external'] },
            { name: 'Users', shortName: 'Users', href: '/users', icon: Users, area: 'people', show: p => p.canManageUsers, keywords: ['people', 'leaders', 'roles'] },
            { name: 'Churches', shortName: 'Churches', href: '/organisations', icon: Building2, area: 'people', show: p => p.canSeeChurches, keywords: ['campus', 'oversight', 'organisations'] },
            { name: 'Accounts', shortName: 'Accounts', href: '/accounts', icon: Wallet, area: 'money', show: p => p.canSeeAccounts, keywords: ['bank', 'balances'] },
            { name: 'Settings', shortName: 'Settings', href: '/settings', icon: Settings, area: 'insight', show: p => p.canEditExpenseWindow, keywords: ['expense window', 'hours'] },
        ],
    },
    {
        label: 'Analytics',
        items: [
            { name: 'Reports', shortName: 'Reports', href: '/reports', icon: BarChart2, area: 'insight', keywords: ['pdf', 'export', 'statement'] },
            { name: 'Analytics', shortName: 'Analytics', href: '/analytics', icon: TrendingUp, area: 'insight', show: p => p.canSeeAnalytics, keywords: ['charts', 'trends'] },
        ],
    },
];

/** The groups this person may see, with empty groups dropped. */
export function visibleNav(p: Permissions): NavGroup[] {
    return NAV
        .map(g => ({ ...g, items: g.items.filter(i => !i.show || i.show(p)) }))
        .filter(g => g.items.length > 0);
}

/**
 * Up to 4 primary destinations for the mobile bottom tab bar (the 5th slot is
 * always "More", which opens a modal with every allowed destination).
 * Always derived from `visibleNav` so permissions never drift.
 */
export function mobilePrimaryTabs(p: Permissions): NavItem[] {
    const allowed = visibleNav(p).flatMap(g => g.items);
    const byHref = new Map(allowed.map(item => [item.href, item]));

    let preferred: string[];
    if (p.canApprove) {
        preferred = ['/dashboard', '/approvals', '/transactions', '/accounts', '/reports'];
    } else if (!p.isSuperAdmin && p.isLeader && !p.canSeeAccounts) {
        preferred = ['/dashboard', '/transactions?new=expense', '/transactions', '/reports'];
    } else {
        preferred = ['/dashboard', '/transactions', '/accounts', '/reports'];
    }

    const picked: NavItem[] = [];
    for (const href of preferred) {
        const item = byHref.get(href);
        if (item && !picked.some(x => x.href === item.href)) {
            picked.push(item);
        }
        if (picked.length === 4) break;
    }

    if (picked.length < 4) {
        for (const item of allowed) {
            if (!picked.some(x => x.href === item.href)) picked.push(item);
            if (picked.length === 4) break;
        }
    }

    return picked;
}

const ROUTE_TITLES: Array<[string, string]> = [
    ['/dashboard', 'Home'],
    ['/transactions/new', 'New transaction'],
    ['/transactions', 'Transactions'],
    ['/approvals', 'Approvals'],
    ['/public-requests', 'Public requests'],
    ['/accounts', 'Accounts'],
    ['/organisations/new', 'New church'],
    ['/organisations/dashboard', 'Church overview'],
    ['/organisations', 'Churches'],
    ['/users', 'Users'],
    ['/reports', 'Reports'],
    ['/analytics', 'Analytics'],
    ['/settings', 'Settings'],
    ['/profile', 'Profile'],
    ['/audit', 'Audit trail'],
    ['/search', 'Search'],
];

/** Concise screen title for the compact mobile top bar. */
export function navTitleForPath(pathname: string): string {
    for (const [prefix, title] of ROUTE_TITLES) {
        if (pathname === prefix || pathname.startsWith(prefix + '/')) {
            return title;
        }
    }
    return 'CI Office';
}

export function isNavItemActive(item: NavItem, pathname: string): boolean {
    const path = item.href.split('?')[0];
    if (item.href.includes('?')) return false; // action links are never "where you are"
    if (item.exact) return pathname === path;
    return pathname === path || pathname.startsWith(path + '/');
}
