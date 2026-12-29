import { NextResponse } from 'next/server';
import { getApiSession, getFlcAccessToken } from '@/lib/auth';
import { addAccountHolder, getHolderSummaries, HolderError } from '@/lib/account-holders';
import { canAdministerInScope } from '@/lib/organisation-access';
import { sendEmail, isEmailConfigured } from '@/lib/email';
import { generateFirstRoleAssignmentEmail } from '@/lib/email-templates';
import {
    FlcGraphError,
    getGraphMemberByEmailOrId,
    isFlcGraphConfigured,
    upsertUserFromGraphMember,
} from '@/lib/flc-graph';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

const forbidden = () => NextResponse.json({ error: "You do not have permission to manage this account's holders" }, { status: 403 });

/** An account's holders, with what each still has open on it. */
export async function GET(_request: Request, context: Context) {
    const session = await getApiSession();
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { id: accountId } = await context.params;
    try {
        if (!(await canAdministerInScope(session, accountId))) return forbidden();
        return NextResponse.json({ holders: await getHolderSummaries(accountId) });
    } catch (error) {
        console.error('[holders] list failed:', error);
        return NextResponse.json({ error: 'Failed to load holders' }, { status: 500 });
    }
}

/** Look up a directory member and make sure they have a local user. */
async function resolveGraphMember(request: Request, graphMemberId: string): Promise<string> {
    if (!isFlcGraphConfigured()) throw new HolderError('FLC Member Directory is not configured.', 503);
    const token = await getFlcAccessToken(request);
    if (!token) throw new HolderError('Please sign in again to assign members from the FLC Directory.', 401);
    const member = await getGraphMemberByEmailOrId({ id: graphMemberId }, token);
    if (!member) throw new HolderError('Selected FLC Directory member was not found or has no email address.', 400);
    return (await upsertUserFromGraphMember(member)).user.id;
}

/** Add a holder: `{ userId }` for an existing user or `{ graphMemberId }` for a directory member. */
export async function POST(request: Request, context: Context) {
    const session = await getApiSession();
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { id: accountId } = await context.params;
    try {
        if (!(await canAdministerInScope(session, accountId))) return forbidden();

        const body = await request.json().catch(() => null);
        const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
        const graphMemberId = typeof body?.graphMemberId === 'string' ? body.graphMemberId.trim() : '';
        if (!userId && !graphMemberId) {
            return NextResponse.json({ error: 'Choose a person to add as a holder' }, { status: 400 });
        }

        const { user, accountName, isFirstRole } = await addAccountHolder({
            accountId,
            userId: userId || await resolveGraphMember(request, graphMemberId),
            actorId: session.user.id,
        });

        // First role ever: tell them they can now sign in. Best-effort.
        if (isFirstRole && user.email && isEmailConfigured()) {
            const baseUrl = (process.env.NEXTAUTH_URL || process.env.APP_URL || '').replace(/\/+$/, '');
            const { subject, html } = generateFirstRoleAssignmentEmail({
                userName: user.name || user.email,
                role: 'COUNCIL_LEADER',
                organisation: accountName,
                loginUrl: `${baseUrl}/auth/login`,
            });
            await sendEmail({ to: user.email, subject, html }).catch(() => false);
        }

        return NextResponse.json({ holders: await getHolderSummaries(accountId) }, { status: 201 });
    } catch (error) {
        if (error instanceof HolderError || error instanceof FlcGraphError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('[holders] add failed:', error);
        return NextResponse.json({ error: 'Failed to add holder' }, { status: 500 });
    }
}
