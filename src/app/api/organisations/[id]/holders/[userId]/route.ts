import { NextResponse } from 'next/server';
import { getApiSession } from '@/lib/auth';
import { getHolderSummaries, HolderError, removeAccountHolder } from '@/lib/account-holders';
import { canAdministerInScope } from '@/lib/organisation-access';

export const dynamic = 'force-dynamic';

/** Remove one holder. The account's other holders keep their access. */
export async function DELETE(_request: Request, context: { params: Promise<{ id: string; userId: string }> }) {
    const session = await getApiSession();
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { id: accountId, userId } = await context.params;
    try {
        if (!(await canAdministerInScope(session, accountId))) {
            return NextResponse.json({ error: "You do not have permission to manage this account's holders" }, { status: 403 });
        }
        await removeAccountHolder({ accountId, userId, actorId: session.user.id });
        return NextResponse.json({ holders: await getHolderSummaries(accountId) });
    } catch (error) {
        if (error instanceof HolderError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('[holders] remove failed:', error);
        return NextResponse.json({ error: 'Failed to remove holder' }, { status: 500 });
    }
}
