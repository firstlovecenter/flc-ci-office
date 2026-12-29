/**
 * Joint accounts against a real Postgres: the races and SQL rules that mocks
 * cannot show. Skipped unless TEST_DATABASE_URL points at a local database
 * holding the current schema:
 *
 *   DATABASE_URL=postgresql://postgres@localhost:5432/flc_test npx prisma db push
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:5432/flc_test npx vitest run joint-accounts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
// Every test empties the tables, so refuse anything that could be real data.
if (url && !(['localhost', '127.0.0.1'].includes(new URL(url).hostname) && new URL(url).pathname.endsWith('_test'))) {
    throw new Error('TEST_DATABASE_URL must be a local database whose name ends in _test');
}

const mocks = vi.hoisted(() => ({ session: null as unknown, sms: [] as string[] }));

vi.mock('@/lib/auth', () => ({
    getApiSession: async () => mocks.session,
    getFlcAccessToken: async () => null,
    authOptions: {},
}));
vi.mock('@/lib/sms', async original => ({
    ...(await original<typeof import('./sms')>()),
    isSmsConfigured: () => true,
    sendSms: async ({ to }: { to: string }) => { mocks.sms.push(to); return true; },
}));
vi.mock('@/lib/email', async original => ({
    ...(await original<typeof import('./email')>()),
    isEmailConfigured: () => false,
    sendEmail: async () => true,
}));
vi.mock('@/lib/expense-window', async original => ({
    ...(await original<typeof import('./expense-window')>()),
    getExpenseWindowStatus: () => ({ isOpen: true }),
}));

describe.skipIf(!url)('joint accounts (database)', () => {
    let prisma: typeof import('./prisma').prisma;
    let campus: string;
    let account: string;
    const ama = randomUUID();
    const kofi = randomUUID();
    const esi = randomUUID();
    const manager = randomUUID();
    const admin = randomUUID();
    const DAY = 86_400_000;

    const signIn = (id: string, role: string, organisationId: string) => {
        mocks.session = { user: { id, role, roles: [role], organisationId, activeUserRole: { id: 'x', role, organisationId } } };
    };
    const json = (method: string, body?: unknown, path = '') =>
        new Request(`http://test.local/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const params = <T,>(value: T) => ({ params: Promise.resolve(value) });

    const entry = (data: Record<string, unknown>) => prisma.transaction.create({
        data: {
            id: randomUUID(), organisationId: account, userId: ama, type: 'EXPENSE', amount: '10', amountInBase: '10',
            description: 'Test', weekNumber: 1, year: 2026, status: 'APPROVED', updatedAt: new Date(), ...data,
        } as never,
    });
    const overdue = (userId: string, data = {}) => entry({ userId, approvedAt: new Date(Date.now() - 2 * DAY), ...data });
    const request = async (amount: number, clientTransactionId?: string) => {
        const { POST } = await import('@/app/api/transactions/route');
        return POST(json('POST', { type: 'EXPENSE', amount, description: 'Fuel', organisationId: account, clientTransactionId }) as never);
    };
    const holders = async () => (await prisma.userRole.findMany({ where: { organisationId: account }, orderBy: { createdAt: 'asc' } })).map(r => r.userId);
    const addHolder = async (userId: string) => {
        const { POST } = await import('@/app/api/organisations/[id]/holders/route');
        return POST(json('POST', { userId }), params({ id: account }));
    };
    const removeHolder = async (userId: string) => {
        const { DELETE } = await import('@/app/api/organisations/[id]/holders/[userId]/route');
        return DELETE(json('DELETE'), params({ id: account, userId }));
    };

    beforeAll(async () => {
        process.env.DATABASE_URL = url;
        ({ prisma } = await import('./prisma'));
        await (await import('./currency')).getAppCurrency();
    });

    beforeEach(async () => {
        await prisma.$executeRawUnsafe('TRUNCATE "Organisation", "User" CASCADE');
        mocks.sms = [];
        campus = randomUUID();
        account = randomUUID();
        const updatedAt = new Date();
        await prisma.organisation.create({ data: { id: campus, name: 'Campus', level: 'CAMPUS', updatedAt } });
        await prisma.organisation.create({ data: { id: account, name: 'Joint', level: 'COUNCIL', accountType: 'OPERATING', parentId: campus, updatedAt } });
        const people: [string, string, string][] = [[ama, 'Ama', '0241111111'], [kofi, 'Kofi', '0242222222'], [esi, 'Esi', '233241111111'], [manager, 'Manager', '0243333333'], [admin, 'Admin', '0244444444']];
        for (const [id, name, phone] of people) {
            await prisma.user.create({ data: { id, name, phone, email: `${id}@example.test`, updatedAt } });
        }
        await prisma.user.update({ where: { id: admin }, data: { activeRole: 'SUPERADMIN' } });
        await prisma.userRole.create({ data: { id: randomUUID(), userId: manager, role: 'CAMPUS_ADMIN', organisationId: campus, updatedAt } });
        signIn(manager, 'CAMPUS_ADMIN', campus);
        expect((await addHolder(ama)).status).toBe(201);
        expect((await addHolder(kofi)).status).toBe(201);
        await entry({ type: 'INCOME', userId: admin, amount: '100', amountInBase: '100', approvedAt: new Date() });
        mocks.sms = [];
    });

    afterAll(async () => { await prisma?.$disconnect(); });

    describe('managing holders', () => {
        it('adds beside existing holders, activates a first role, and audits it', async () => {
            expect(await holders()).toEqual([ama, kofi]);
            expect(await prisma.user.findUnique({ where: { id: kofi } })).toMatchObject({ activeRole: 'COUNCIL_LEADER', organisationId: account });
            expect(await prisma.auditLog.count({ where: { entityId: account, actionType: 'ROLE_CHANGE' } })).toBe(2);
        });

        it('refuses a duplicate, an archived user, and anyone without scope', async () => {
            expect((await addHolder(ama)).status).toBe(409);
            await prisma.user.update({ where: { id: esi }, data: { archived: true } });
            expect((await addHolder(esi)).status).toBe(400);
            signIn(ama, 'COUNCIL_LEADER', account);
            expect((await addHolder(esi)).status).toBe(403);
            expect((await removeHolder(kofi)).status).toBe(403);
            signIn(manager, 'CAMPUS_ADMIN', randomUUID());
            expect((await removeHolder(kofi)).status).toBe(403);
        });

        it('leaves a super admin a super admin', async () => {
            expect((await addHolder(admin)).status).toBe(201);
            expect((await prisma.user.findUnique({ where: { id: admin } }))?.activeRole).toBe('SUPERADMIN');
        });

        it('removes one holder, keeps the rest, their history, and switches to another account', async () => {
            const other = randomUUID();
            await prisma.organisation.create({ data: { id: other, name: 'Other', level: 'COUNCIL', accountType: 'OPERATING', parentId: campus, updatedAt: new Date() } });
            const otherRole = await prisma.userRole.create({ data: { id: randomUUID(), userId: ama, role: 'COUNCIL_LEADER', organisationId: other, updatedAt: new Date() } });
            await entry({ userId: ama, status: 'PENDING' });
            expect((await removeHolder(ama)).status).toBe(200);
            expect(await holders()).toEqual([kofi]);
            expect(await prisma.user.findUnique({ where: { id: ama } })).toMatchObject({ activeUserRoleId: otherRole.id, organisationId: other });
            expect(await prisma.transaction.count({ where: { userId: ama, status: 'PENDING' } })).toBe(1);
            expect((await removeHolder(ama)).status).toBe(404);
            expect((await removeHolder(kofi)).status).toBe(200);
            expect(await prisma.user.findUnique({ where: { id: kofi } })).toMatchObject({ activeRole: null, organisationId: null });
        });

        it('does not let the account edit form replace holders', async () => {
            const { PUT } = await import('@/app/api/organisations/[id]/route');
            const edit = (extra: object) => PUT(json('PUT', { name: 'Renamed', level: 'COUNCIL', parentId: campus, accountType: 'OPERATING', ...extra }), params({ id: account }));
            expect((await edit({ leaderId: esi })).status).toBe(409);
            expect((await edit({ leaderId: null })).status).toBe(409);
            expect((await edit({ leaderId: ama })).status).toBe(200);
            expect((await edit({})).status).toBe(200);
            expect(await holders()).toEqual([ama, kofi]);
        });

        it('moves everyone on to their other account when this one closes', async () => {
            const other = randomUUID();
            await prisma.organisation.create({ data: { id: other, name: 'Other', level: 'COUNCIL', accountType: 'OPERATING', parentId: campus, updatedAt: new Date() } });
            await prisma.userRole.create({ data: { id: randomUUID(), userId: ama, role: 'COUNCIL_LEADER', organisationId: other, updatedAt: new Date() } });
            const { POST } = await import('@/app/api/organisations/[id]/close/route');
            const res = await POST(json('POST', { disposition: 'WITHDRAW' }), params({ id: account }));
            expect(res.status).toBe(200);
            expect(await prisma.user.findUnique({ where: { id: ama } })).toMatchObject({ activeRole: 'COUNCIL_LEADER', organisationId: other });
        });
    });

    describe('balance races', () => {
        it('lets only one of two simultaneous requests take the same money', async () => {
            const send = (id: string) => { signIn(id, 'COUNCIL_LEADER', account); return request(80); };
            const statuses = (await Promise.all([send(ama), send(kofi), send(ama), send(kofi)])).map(r => r.status).sort();
            expect(statuses.filter(s => s === 400)).toHaveLength(3);
            expect(await prisma.transaction.count({ where: { status: 'PENDING' } })).toBe(1);
        });

        it('returns the original for a simultaneous retry instead of refusing it', async () => {
            signIn(ama, 'COUNCIL_LEADER', account);
            const key = randomUUID();
            const results = await Promise.all([request(80, key), request(80, key), request(80, key)]);
            expect(results.every(r => r.ok)).toBe(true);
            expect(await prisma.transaction.count({ where: { status: 'PENDING' } })).toBe(1);
            expect(await prisma.auditLog.count({ where: { entityType: 'Transaction' } })).toBe(1);
        });

        it('cannot approve one request twice, or two requests past the balance', async () => {
            const { PATCH } = await import('@/app/api/transactions/[id]/route');
            const approve = (id: string) => PATCH(json('PATCH', { status: 'APPROVED', chargeAmount: 1 }) as never, params({ id }));
            const one = await entry({ status: 'PENDING', amount: '50', amountInBase: '50' });
            signIn(manager, 'CAMPUS_ADMIN', campus);
            const twice = await Promise.all([approve(one.id), approve(one.id)]);
            expect(twice.map(r => r.status).sort()).toEqual([200, 400]);
            expect(await prisma.transaction.count({ where: { isCharge: true } })).toBeLessThanOrEqual(1);

            const [a, b] = [await entry({ status: 'PENDING', amount: '40', amountInBase: '40' }), await entry({ status: 'PENDING', amount: '40', amountInBase: '40' })];
            await Promise.all([approve(a.id), approve(b.id)]);
            const { getOrganisationApprovedBalance } = await import('./balance');
            expect(Number(await getOrganisationApprovedBalance(account))).toBeGreaterThanOrEqual(0);
        });

        it('cannot turn one public request into two withdrawals', async () => {
            const pub = await prisma.publicExpenseRequest.create({
                data: { requesterName: 'R', churchName: 'C', momoName: 'M', momoNumber: '1', amount: '20', description: 'D', campusOrganisationId: campus, updatedAt: new Date() },
            });
            const route = await import('@/app/api/public-expense/[id]/route');
            const submit = () => route.PATCH(json('PATCH', { action: 'process', organisationId: account }) as never, params({ id: pub.id }));
            const statuses = (await Promise.all([submit(), submit()])).map(r => r.status).sort();
            expect(statuses).toEqual([200, 400]);
            expect(await prisma.transaction.count({ where: { status: 'PENDING' } })).toBe(1);
        });
    });

    describe('missing receipts', () => {
        const overdueIds = async (viewer = kofi) => (await (await import('./receipt-compliance')).getAccountOverdueReceipts(account, viewer)).map(t => t.id);

        it("blocks every holder on one holder's missing receipt, naming who requested it", async () => {
            await overdue(ama, { description: 'Generator' });
            signIn(kofi, 'COUNCIL_LEADER', account);
            const res = await request(5);
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain('requested by Ama');
        });

        it('keeps counting after the requester is removed, and clears once uploaded or waived', async () => {
            const t = await overdue(ama);
            expect((await removeHolder(ama)).status).toBe(200);
            expect(await overdueIds()).toEqual([t.id]);
            await prisma.transaction.update({ where: { id: t.id }, data: { receiptWaived: true } });
            expect(await overdueIds()).toEqual([]);
        });

        it('ignores entries by managers, transfers, charges and recent approvals', async () => {
            await overdue(manager);
            await overdue(admin);
            await overdue(ama, { transferId: randomUUID() });
            await overdue(ama, { isCharge: true });
            await overdue(ama, { approvedAt: new Date() });
            expect(await overdueIds()).toEqual([]);
        });

        it("does not show one account's receipts to someone without access", async () => {
            await overdue(ama);
            const { GET } = await import('@/app/api/transactions/overdue-receipts/route');
            const get = () => GET(json('GET', undefined, `/transactions/overdue-receipts?organisationId=${account}`));
            signIn(esi, 'COUNCIL_LEADER', randomUUID());
            expect((await get()).status).toBe(403);
            signIn(kofi, 'COUNCIL_LEADER', account);
            expect((await (await get()).json()).overdueApprovals).toHaveLength(1);
        });
    });

    it('alerts every holder of a deposit, a shared number once', async () => {
        await addHolder(esi); // same phone as Ama, typed differently
        const { POST } = await import('@/app/api/transactions/route');
        signIn(admin, 'SUPERADMIN', campus);
        const res = await POST(json('POST', { type: 'INCOME', amount: 10, description: 'Offering', organisationId: account }) as never);
        expect(res.ok).toBe(true);
        expect(mocks.sms.filter(p => p === '0241111111' || p === '233241111111')).toHaveLength(1);
        expect(mocks.sms.filter(p => p === '0242222222')).toHaveLength(1);
    });
});
