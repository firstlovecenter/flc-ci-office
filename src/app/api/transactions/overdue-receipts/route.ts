import { NextResponse } from 'next/server';
import { getApiSession } from '@/lib/auth';
import { hasOrganisationAccess } from '@/lib/organisations';
import { getAccountOverdueReceipts, getOwnOverdueReceipts } from '@/lib/receipt-compliance';

// Force dynamic rendering - data is user specific
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    // For one account: everything blocking it, whichever holder requested it, so
    // the caller must have access to that account. Otherwise just their own.
    const organisationId = new URL(request.url).searchParams.get('organisationId');
    if (organisationId) {
        const scopeId = session.user.activeUserRole?.organisationId || session.user.organisationId;
        if (!(await hasOrganisationAccess({ role: session.user.role, organisationId: scopeId }, organisationId))) {
            return new NextResponse('Forbidden', { status: 403 });
        }
    }
    const overdueApprovals = organisationId
        ? await getAccountOverdueReceipts(organisationId, session.user.id)
        : await getOwnOverdueReceipts(session.user.id);

    return NextResponse.json(
        {
            overdueApprovals: overdueApprovals.map((t) => ({
                id: t.id,
                description: t.description,
                amount: t.amount,
                approvedAt: t.approvedAt.toISOString(),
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
