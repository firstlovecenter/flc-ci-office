import { describe, it, expect } from 'vitest';
import { computePermissions } from '@/hooks/usePermissions';
import { mobilePrimaryTabs, navTitleForPath, visibleNav } from './nav-config';

describe('mobilePrimaryTabs', () => {
    it('gives account holders Home, Withdraw, History, and Reports (max 4)', () => {
        const tabs = mobilePrimaryTabs(computePermissions('COUNCIL_LEADER'));
        expect(tabs.map(t => t.href)).toEqual([
            '/dashboard',
            '/transactions?new=expense',
            '/transactions',
            '/reports',
        ]);
    });

    it('gives campus admins Home, Approvals, History, and Accounts', () => {
        const tabs = mobilePrimaryTabs(computePermissions('CAMPUS_ADMIN'));
        expect(tabs).toHaveLength(4);
        expect(tabs.map(t => t.href)).toEqual([
            '/dashboard',
            '/approvals',
            '/transactions',
            '/accounts',
        ]);
    });

    it('gives superadmin Home, Approvals, History, and Accounts', () => {
        const tabs = mobilePrimaryTabs(computePermissions('SUPERADMIN'));
        expect(tabs).toHaveLength(4);
        expect(tabs.map(t => t.href)).toEqual([
            '/dashboard',
            '/approvals',
            '/transactions',
            '/accounts',
        ]);
    });

    it('never includes items hidden by visibleNav', () => {
        const p = computePermissions('OVERSIGHT_LEADER');
        const allowedHrefs = new Set(visibleNav(p).flatMap(g => g.items.map(i => i.href)));
        const tabs = mobilePrimaryTabs(p);
        expect(tabs.length).toBeLessThanOrEqual(4);
        for (const tab of tabs) {
            expect(allowedHrefs.has(tab.href)).toBe(true);
        }
    });
});

describe('navTitleForPath', () => {
    it('maps known paths to concise mobile header titles', () => {
        expect(navTitleForPath('/dashboard')).toBe('Home');
        expect(navTitleForPath('/transactions')).toBe('Transactions');
        expect(navTitleForPath('/transactions/new')).toBe('New transaction');
        expect(navTitleForPath('/approvals')).toBe('Approvals');
        expect(navTitleForPath('/accounts')).toBe('Accounts');
        expect(navTitleForPath('/organisations')).toBe('Churches');
        expect(navTitleForPath('/users/abc123')).toBe('Users');
        expect(navTitleForPath('/public-requests')).toBe('Public requests');
        expect(navTitleForPath('/profile')).toBe('Profile');
    });

    it('falls back to CI Office for unknown routes', () => {
        expect(navTitleForPath('/something-else')).toBe('CI Office');
    });
});
