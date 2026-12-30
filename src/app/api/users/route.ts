import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getApiSession, getFlcAccessToken } from '@/lib/auth';
import { getDescendantOrganisationIds } from '@/lib/organisations';
import { validateRoleAssignment } from '@/lib/roleValidation';
import {
  autoSyncUsersBatchFromGraph,
  FlcGraphError,
  getGraphMemberByEmailOrId,
  isFlcGraphConfigured,
  upsertUserFromGraphMember,
} from '@/lib/flc-graph';
import { sendEmail, isEmailConfigured } from '@/lib/email';
import { generateFirstRoleAssignmentEmail } from '@/lib/email-templates';
import crypto from 'crypto';

// Force dynamic rendering - user list is role/organisation specific
export const dynamic = 'force-dynamic';

const ADMIN_ROLES = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];

export async function GET(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    if (!ADMIN_ROLES.includes(session.user.role)) {
        return new NextResponse('Forbidden', { status: 403 });
    }

    try {
        const { searchParams } = new URL(request.url);
        const availableOnly = searchParams.get('available') === 'true';

        const whereClause: any = {
            archived: false,
        };

        let filterOrganisationId = session.user.organisationId;
        if (session.user.activeUserRole?.organisationId) {
            filterOrganisationId = session.user.activeUserRole.organisationId;
        }

        if (availableOnly) {
            if (session.user.role !== 'SUPERADMIN') {
                const allowedOrganisationIds = filterOrganisationId
                    ? await getDescendantOrganisationIds(filterOrganisationId)
                    : [];

                whereClause.OR = [
                    { organisationId: null },
                    { organisationId: { in: allowedOrganisationIds } },
                ];
            }
        } else {
            if (session.user.role !== 'SUPERADMIN') {
                if (filterOrganisationId) {
                    const allowedOrganisationIds = await getDescendantOrganisationIds(filterOrganisationId);
                    whereClause.organisationId = { in: allowedOrganisationIds };
                } else {
                    return NextResponse.json([]);
                }
            }
        }

        const users = await prisma.user.findMany({
            where: whereClause,
            include: {
                organisation: true,
                baseCurrency: {
                    select: {
                        id: true,
                        code: true,
                        name: true,
                        symbol: true,
                    },
                },
                userRoles: {
                    include: {
                        organisation: {
                            select: {
                                id: true,
                                name: true,
                                level: true,
                            },
                        },
                    },
                },
            },
            orderBy: {
                name: 'asc',
            },
        });

        const flcAccessToken = await getFlcAccessToken(request);
        const syncedById = await autoSyncUsersBatchFromGraph(users, flcAccessToken);

        const safeUsers = users.map((user) => {
            const { password: _, ...rest } = user;
            const synced = syncedById.get(user.id);
            return synced ? { ...rest, ...synced } : rest;
        });

        return NextResponse.json(safeUsers);
    } catch {
        return new NextResponse('Internal Error', { status: 500 });
    }
}

/**
 * Import/upsert a user strictly from the FLC Member Graph.
 * Local manual user creation and local passwords are no longer supported.
 */
export async function POST(request: Request) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!ADMIN_ROLES.includes(session.user.role)) {
        return NextResponse.json({ error: 'Forbidden - Admin role required' }, { status: 403 });
    }

    try {
        const body = await request.json();
        const graphMemberId =
            typeof body?.graphMemberId === 'string' && body.graphMemberId.trim()
                ? body.graphMemberId.trim()
                : typeof body?.graphMember?.id === 'string' && body.graphMember.id.trim()
                    ? body.graphMember.id.trim()
                    : undefined;
        const email =
            typeof body?.email === 'string' && body.email.trim()
                ? body.email.trim().toLowerCase()
                : typeof body?.graphMember?.email === 'string' && body.graphMember.email.trim()
                    ? body.graphMember.email.trim().toLowerCase()
                    : undefined;
        const roleOrganisationPairs = Array.isArray(body?.roleOrganisationPairs)
            ? body.roleOrganisationPairs
            : [];

        if (!graphMemberId && !email) {
            return NextResponse.json(
                { error: 'Please select a member from the FLC Directory.' },
                { status: 400 },
            );
        }

        if (!isFlcGraphConfigured()) {
            return NextResponse.json(
                { error: 'FLC Member Directory is not configured.' },
                { status: 503 },
            );
        }

        const flcAccessToken = await getFlcAccessToken(request);
        if (!flcAccessToken) {
            return NextResponse.json(
                { error: 'Please sign out and sign in again to add users from the FLC Directory.' },
                { status: 401 },
            );
        }

        const graphMember = await getGraphMemberByEmailOrId(
            { id: graphMemberId, email },
            flcAccessToken,
        );

        if (!graphMember) {
            return NextResponse.json(
                { error: 'Member not found in FLC Directory or has no email address.' },
                { status: 404 },
            );
        }

        const hasRoles = roleOrganisationPairs.length > 0;
        const userRoles: string[] = hasRoles
            ? Array.from(new Set(roleOrganisationPairs.map((pair: any) => pair.role as string)))
            : [];
        const firstDept = hasRoles ? roleOrganisationPairs[0].organisationId : null;

        if (hasRoles) {
            const validation = await validateRoleAssignment(
                'new-user',
                userRoles,
                firstDept,
                graphMember.email,
            );
            if (!validation.valid) {
                return NextResponse.json({ error: validation.error }, { status: 400 });
            }

            if (session.user.role !== 'SUPERADMIN') {
                const filterOrganisationId =
                    session.user.activeUserRole?.organisationId || session.user.organisationId;

                if (!filterOrganisationId) {
                    return NextResponse.json(
                        { error: 'Forbidden - No organisation assigned' },
                        { status: 403 },
                    );
                }

                const allowedOrganisationIds = await getDescendantOrganisationIds(filterOrganisationId);
                for (const pair of roleOrganisationPairs) {
                    if (!allowedOrganisationIds.includes(pair.organisationId)) {
                        return NextResponse.json(
                            { error: 'Forbidden - Cannot assign user in this organisation' },
                            { status: 403 },
                        );
                    }
                }

                const userDept = firstDept
                    ? await prisma.organisation.findUnique({ where: { id: firstDept } })
                    : null;
                const adminDept = await prisma.organisation.findUnique({
                    where: { id: filterOrganisationId },
                });

                if (userDept && adminDept) {
                    const ORGANISATION_HIERARCHY: Record<string, number> = {
                        DENOMINATION: 1,
                        OVERSIGHT: 2,
                        CAMPUS: 3,
                        STREAM: 4,
                        COUNCIL: 5,
                    };

                    const userDeptLevel = userDept.level ? ORGANISATION_HIERARCHY[userDept.level] : 999;
                    const adminDeptLevel = adminDept.level ? ORGANISATION_HIERARCHY[adminDept.level] : 999;

                    if (userDeptLevel < adminDeptLevel) {
                        return NextResponse.json(
                            { error: 'Forbidden - Cannot create user at higher organisation level' },
                            { status: 403 },
                        );
                    }
                }
            }
        }

        const { user, created } = await upsertUserFromGraphMember(graphMember);
        const existingRoleCount = created
            ? 0
            : await prisma.userRole.count({ where: { userId: user.id } });

        if (hasRoles) {
            await prisma.userRole.createMany({
                data: roleOrganisationPairs.map((pair: any) => ({
                    id: crypto.randomUUID(),
                    userId: user.id,
                    role: pair.role,
                    organisationId: pair.organisationId,
                    updatedAt: new Date(),
                })),
                skipDuplicates: true,
            });

            if (existingRoleCount === 0) {
                const firstUserRole = await prisma.userRole.findFirst({
                    where: { userId: user.id },
                    orderBy: { createdAt: 'asc' },
                });

                if (firstUserRole) {
                    await prisma.user.update({
                        where: { id: user.id },
                        data: {
                            activeUserRoleId: firstUserRole.id,
                            activeRole: firstUserRole.role,
                            organisationId: firstUserRole.organisationId,
                            updatedAt: new Date(),
                        },
                    });

                    try {
                        if (user.email && isEmailConfigured()) {
                            const org = await prisma.organisation.findUnique({
                                where: { id: firstUserRole.organisationId },
                                select: { name: true },
                            });
                            const baseUrl = (process.env.NEXTAUTH_URL || process.env.APP_URL || '').replace(/\/+$/, '');
                            const { subject, html } = generateFirstRoleAssignmentEmail({
                                userName: user.name || user.email,
                                role: firstUserRole.role || '',
                                organisation: org?.name || 'CI Office',
                                loginUrl: `${baseUrl}/auth/login`,
                            });
                            await sendEmail({ to: user.email, subject, html }).catch(() => false);
                        }
                    } catch (err) {
                        console.error('Failed to send welcome email:', err);
                    }
                }
            }
        }

        const { password: _, ...safeUser } = user;
        return NextResponse.json(
            { ...safeUser, alreadyExisted: !created },
            { status: created ? 201 : 200 },
        );
    } catch (error) {
        if (error instanceof FlcGraphError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('Import FLC Graph user error:', error);
        return NextResponse.json({ error: 'Failed to add user from FLC Directory.' }, { status: 500 });
    }
}
