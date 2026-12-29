import { describe, it, expect } from 'vitest';
import { describeHolding, formatHolderNames, holdersFrom, uniquePhones, type Leader } from './holders';
import { formatGhanaPhone } from './sms';

const ama: Leader = { id: 'a', name: 'Ama', email: 'ama@example.test' };
const kofi: Leader = { id: 'k', name: 'Kofi', email: 'kofi@example.test' };
const esi: Leader = { id: 'e', name: null, email: 'esi@example.test' };

describe('holdersFrom', () => {
    it('returns every holder, not only the first', () => {
        expect(holdersFrom([{ role: 'COUNCIL_LEADER', user: ama }, { role: 'COUNCIL_LEADER', user: kofi }])).toEqual([ama, kofi]);
    });

    it('leaves out managers, empty rows and repeats', () => {
        expect(holdersFrom([
            { role: 'COUNCIL_ADMIN', user: kofi },
            { role: 'COUNCIL_LEADER', user: ama },
            { role: 'CAMPUS_LEADER', user: ama },
            { role: 'COUNCIL_LEADER', user: null },
            { role: null, user: esi },
        ])).toEqual([ama]);
        expect(holdersFrom(undefined)).toEqual([]);
    });
});

describe('formatHolderNames', () => {
    it('reads naturally for one, two, three and many', () => {
        expect(formatHolderNames([])).toBe('');
        expect(formatHolderNames([ama])).toBe('Ama');
        expect(formatHolderNames([ama, kofi])).toBe('Ama and Kofi');
        expect(formatHolderNames([ama, kofi, esi])).toBe('Ama, Kofi and esi@example.test');
        expect(formatHolderNames([ama, kofi, esi, ama])).toBe('Ama, Kofi and 2 others');
    });
});

describe('describeHolding', () => {
    it('is worded for the viewer, matched by id rather than name', () => {
        expect(describeHolding([], 'a')).toBe('No holder assigned yet.');
        expect(describeHolding([ama], 'a')).toBe('You hold this account.');
        expect(describeHolding([ama, kofi], 'a')).toBe('You hold this account with Kofi.');
        expect(describeHolding([{ ...ama, id: 'other' }], 'a')).toBe('Held by Ama');
    });
});

describe('uniquePhones', () => {
    it('messages a shared number once, however it was typed', () => {
        const people = [{ phone: '0241234567' }, { phone: '233241234567' }, { phone: null }, { phone: ' ' }, { phone: '0209999999' }];
        expect(uniquePhones(people, formatGhanaPhone)).toEqual(['0241234567', '0209999999']);
    });
});
