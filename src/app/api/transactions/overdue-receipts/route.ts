import { NextResponse } from 'next/server';
import { getApiSession } from '@/lib/auth';
import { getDescendantOrganisationIds, hasOrganisationAccess } from '@/lib/organisations';
import {
    getAccountOverdueReceipts,
    getOwnOverdueReceipts,
    getScopeOverdueReceipts,
} from '@/lib/receipt-compliance';

// Force dynamic rendering - data is user specific
export const dynamic = 'force-dynamic';

const ADMIN_ROLES = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];

export async function GET(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    const role = (session.user.role || '').toUpperCase();
    const scopeId = session.user.activeUserRole?.organisationId || session.user.organisationId;
    const organisationId = new URL(request.url).searchParams.get('organisationId');

    let overdueApprovals;
    if (organisationId) {
        // For one account: everything blocking it, whichever holder requested it, so
        // the caller must have access to that account.
        if (!(await hasOrganisationAccess({ role: session.user.role, organisationId: scopeId }, organisationId))) {
            return new NextResponse('Forbidden', { status: 403 });
        }
        overdueApprovals = await getAccountOverdueReceipts(organisationId, session.user.id);
    } else if (ADMIN_ROLES.includes(role)) {
        // Match /api/attention's overdueInScope filter 1-for-1.
        const scope = role === 'SUPERADMIN' || role === 'DENOMINATION_ADMIN'
            ? null
            : (scopeId ? await getDescendantOrganisationIds(scopeId) : []);
        overdueApprovals = await getScopeOverdueReceipts(scope);
    } else if (role === 'COUNCIL_LEADER' && scopeId) {
        overdueApprovals = await getAccountOverdueReceipts(scopeId, session.user.id);
    } else {
        overdueApprovals = await getOwnOverdueReceipts(session.user.id);
    }

    return NextResponse.json(
        {
            overdueApprovals: overdueApprovals.map((t) => ({
                id: t.id,
                description: t.description,
                amount: t.amount,
                approvedAt: t.approvedAt.toISOString(),
                organisationId: t.organisationId,
                organisationName: t.organisationName,
                requestedBy: t.requestedBy.id === session.user.id ? null : t.requestedBy.name || 'another holder',
            })),
        },
        {
            headers: {
                'Cache-Control': 'private, no-store, no-cache, must-revalidate',
            },
        }
    );
}
