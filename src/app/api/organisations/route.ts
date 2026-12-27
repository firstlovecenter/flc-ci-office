import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { OrganisationLevel } from '@prisma/client';
import { getServerSession } from 'next-auth';
import { authOptions, getFlcAccessToken } from '@/lib/auth';

import { getDescendantOrganisationIds, canCreateOrganisationLevel, canCreateAccount, getLeaderRoleForLevel, getAdminRoleForLevel } from '@/lib/organisations';
import { validateParentChild, validateAccountTypeForLevel, isBankAccount, requiresLeaderOnCreate } from '@/lib/org-model';
import {
    FlcGraphError,
    getGraphMemberByEmailOrId,
    isFlcGraphConfigured,
    upsertUserFromGraphMember,
} from '@/lib/flc-graph';
import { sendEmail, isEmailConfigured } from '@/lib/email';
import { generateFirstRoleAssignmentEmail } from '@/lib/email-templates';
import crypto from 'crypto';
import type { AccountType, Role } from '@prisma/client';

// Force dynamic rendering - data is user/role specific
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
    const session = await getServerSession(authOptions);

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const { searchParams } = new URL(request.url);
        const fetchAll = searchParams.get('all') === 'true';
        const includeClosed = searchParams.get('includeClosed') === 'true';

        let whereClause: any = {};

        // By default, exclude closed organisations unless specifically requested
        if (!includeClosed) {
            whereClause.isActive = true;
        }

        // Determine which organisation to use for filtering
        // For users with multiple roles, use the activeUserRole's organisation
        // For users with single roles, use their session organisation
        let filterOrganisationId = session.user.organisationId;
        
        if (session.user.activeUserRole?.organisationId) {
            filterOrganisationId = session.user.activeUserRole.organisationId;
        }

        // If fetching all organisations (for dropdowns), return based on role
        if (fetchAll) {
            if (session.user.role === 'SUPERADMIN') {
                // Superadmin can see all organisations (whereClause already has isActive filter)
            } else if (filterOrganisationId) {
                // Others see their organisation and descendants. Closed rows are
                // pruned from the active walk, so asking for them means walking
                // the inactive tree too — otherwise `includeClosed` returns
                // nothing extra for anyone but a superadmin.
                const allowedIds = await getDescendantOrganisationIds(filterOrganisationId, includeClosed);
                whereClause.id = { in: allowedIds };
            } else {
                // Non-superadmin users without organisation assignment return empty
                return NextResponse.json([]);
            }
        } else {
            // Regular fetch - exclude user's own organisation and siblings
            if (session.user.role === 'SUPERADMIN') {
                // Superadmin can see all organisations (whereClause already has isActive filter)
            } else if (filterOrganisationId) {
                const allowedIds = await getDescendantOrganisationIds(filterOrganisationId, includeClosed);

                // Remove the user's own organisation from the list
                const filteredIds = allowedIds.filter(id => id !== filterOrganisationId);
                
                if (filteredIds.length === 0) {
                    // User has no child organisations
                    return NextResponse.json([]);
                }
                
                whereClause.id = { in: filteredIds };
            } else {
                // User has no organisation assigned, so they can't see any organisations
                return NextResponse.json([]);
            }
        }

        const organisations = await prisma.organisation.findMany({
            where: whereClause,
            include: {
                parent: true,
                children: {
                    where: includeClosed ? {} : { isActive: true },
                },
                userRoles: {
                    where: {
                        OR: [
                            { role: 'COUNCIL_LEADER' },
                            { role: 'STREAM_LEADER' },
                            { role: 'CAMPUS_LEADER' },
                            { role: 'OVERSIGHT_LEADER' },
                            { role: 'DENOMINATION_LEADER' },
                            { role: 'CAMPUS_ADMIN' },
                            { role: 'OVERSIGHT_ADMIN' },
                            { role: 'DENOMINATION_ADMIN' },
                        ],
                    },
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                title: true,
                                email: true,
                                phone: true,
                                image: true,
                                graphMemberId: true,
                            },
                        },
                    },
                },
                _count: {
                    select: {
                        children: true,
                        userRoles: true,
                        transactions: true,
                    },
                },
            },
        });

        // For non-superadmin users, exclude their own organisation and sibling organisations
        let filteredOrganisations = organisations;
        if (session.user.role !== 'SUPERADMIN' && !fetchAll) {
            const filterOrganisationId = session.user.activeUserRole?.organisationId || session.user.organisationId;
            if (filterOrganisationId) {
                filteredOrganisations = organisations.filter(dept => dept.id !== filterOrganisationId);
            }
        }

        return NextResponse.json(filteredOrganisations);
    } catch (error) {
        return new NextResponse('Internal Error', { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await getServerSession(authOptions);

    if (!session) {
        return new NextResponse('Unauthorized', { status: 401 });
    }

    try {
        const body = await request.json();
        const {
            name,
            level,
            parentId,
            leaderId,
            leaderGraphMemberId,
            leaderGraphMember,
            adminId,
            adminGraphMemberId,
            adminGraphMember,
            accountType,
        } = body;

        if (!level) {
            return NextResponse.json({ error: 'Church level is required' }, { status: 400 });
        }

        if (!name || !String(name).trim()) {
            return NextResponse.json(
                { error: isBankAccount(level) ? 'Account name is required' : 'Church name is required' },
                { status: 400 }
            );
        }

        let normalizedLeaderId = typeof leaderId === 'string' && leaderId.trim() ? leaderId.trim() : null;
        let resolvedAdminId = typeof adminId === 'string' && adminId.trim() ? adminId.trim() : null;

        const leaderRefId =
            typeof leaderGraphMemberId === 'string' && leaderGraphMemberId.trim()
                ? leaderGraphMemberId.trim()
                : typeof leaderGraphMember?.id === 'string' && leaderGraphMember.id.trim()
                    ? leaderGraphMember.id.trim()
                    : undefined;
        const leaderRefEmail =
            typeof leaderGraphMember?.email === 'string' && leaderGraphMember.email.trim()
                ? leaderGraphMember.email.trim().toLowerCase()
                : undefined;

        const adminRefId =
            typeof adminGraphMemberId === 'string' && adminGraphMemberId.trim()
                ? adminGraphMemberId.trim()
                : typeof adminGraphMember?.id === 'string' && adminGraphMember.id.trim()
                    ? adminGraphMember.id.trim()
                    : undefined;
        const adminRefEmail =
            typeof adminGraphMember?.email === 'string' && adminGraphMember.email.trim()
                ? adminGraphMember.email.trim().toLowerCase()
                : undefined;

        // Validate required leader (optional for bank accounts)
        if (requiresLeaderOnCreate(level) && !normalizedLeaderId && !leaderRefId && !leaderRefEmail) {
            return NextResponse.json(
                { error: 'A leader must be selected for the church' },
                { status: 400 }
            );
        }

        // Resolve leader/admin from FLC Member Graph when graph member references are passed
        if ((!normalizedLeaderId && (leaderRefId || leaderRefEmail)) || (!resolvedAdminId && (adminRefId || adminRefEmail))) {
            if (!isFlcGraphConfigured()) {
                return NextResponse.json(
                    { error: 'FLC Member Directory is not configured.' },
                    { status: 503 }
                );
            }
            const flcAccessToken = await getFlcAccessToken(request);
            if (!flcAccessToken) {
                return NextResponse.json(
                    { error: 'Please sign in again to assign members from the FLC Directory.' },
                    { status: 401 }
                );
            }

            if (!normalizedLeaderId && (leaderRefId || leaderRefEmail)) {
                const gm = await getGraphMemberByEmailOrId(
                    { id: leaderRefId, email: leaderRefEmail },
                    flcAccessToken,
                );
                if (!gm) {
                    return NextResponse.json(
                        { error: 'Selected FLC Directory member was not found or has no email address.' },
                        { status: 400 }
                    );
                }
                const { user: upserted } = await upsertUserFromGraphMember(gm);
                normalizedLeaderId = upserted.id;
            }

            if (!resolvedAdminId && (adminRefId || adminRefEmail)) {
                const gm = await getGraphMemberByEmailOrId(
                    { id: adminRefId, email: adminRefEmail },
                    flcAccessToken,
                );
                if (!gm) {
                    return NextResponse.json(
                        { error: 'Selected FLC Directory manager was not found or has no email address.' },
                        { status: 400 }
                    );
                }
                const { user: upserted } = await upsertUserFromGraphMember(gm);
                resolvedAdminId = upserted.id;
            }
        }

        // Verify the leader/holder exists if provided
        let leader = null;
        if (normalizedLeaderId) {
            leader = await prisma.user.findUnique({
                where: { id: normalizedLeaderId },
                include: { userRoles: true },
            });

            if (!leader) {
                return NextResponse.json(
                    { error: isBankAccount(level) ? 'Selected holder not found' : 'Selected leader not found' },
                    { status: 400 }
                );
            }
        }

        // Verify the admin exists if provided
        let admin = null;
        if (resolvedAdminId) {
            admin = await prisma.user.findUnique({
                where: { id: resolvedAdminId },
                include: { userRoles: true },
            });

            if (!admin) {
                return NextResponse.json(
                    { error: 'Selected admin not found' },
                    { status: 400 }
                );
            }

            // Ensure admin is different from leader
            if (normalizedLeaderId && resolvedAdminId === normalizedLeaderId) {
                return NextResponse.json(
                    { error: 'Admin must be different from leader' },
                    { status: 400 }
                );
            }
        }

        // Get user's organisation to check level
        const filterOrganisationId = session.user.activeUserRole?.organisationId || session.user.organisationId;
        let userOrganisationLevel: OrganisationLevel | undefined;
        if (filterOrganisationId) {
            const userOrganisation = await prisma.organisation.findUnique({
                where: { id: filterOrganisationId },
                select: { level: true },
            });
            userOrganisationLevel = userOrganisation?.level ?? undefined;
        }

        // Check if user has permission to create this entity
        const canCreate = level === 'COUNCIL'
            ? canCreateAccount(session.user.role, userOrganisationLevel)
            : canCreateOrganisationLevel(session.user.role, userOrganisationLevel, level);
        
        if (!canCreate) {
            return NextResponse.json(
                { error: level === 'COUNCIL'
                    ? 'You do not have permission to open accounts'
                    : 'You do not have permission to create churches at this level' },
                { status: 403 }
            );
        }

        // If parentId is provided, verify user has access to that organisation
        if (parentId && session.user.role !== 'SUPERADMIN') {
            const allowedIds = filterOrganisationId 
                ? await getDescendantOrganisationIds(filterOrganisationId)
                : [];
            
            if (!allowedIds.includes(parentId)) {
                return NextResponse.json(
                    { error: 'You do not have access to the selected parent church' },
                    { status: 403 }
                );
            }
        }

        // Accounts attach under Campus (not a church hierarchy step; STREAM removed).
        let parentLevel: OrganisationLevel | null = null;
        if (parentId) {
            const parent = await prisma.organisation.findUnique({
                where: { id: parentId },
                select: { level: true, isActive: true },
            });
            if (!parent || !parent.isActive) {
                return NextResponse.json({ error: 'Parent church not found or inactive' }, { status: 400 });
            }
            parentLevel = parent.level;
        }

        const parentCheck = validateParentChild(level, parentLevel);
        if (!parentCheck.ok) {
            return NextResponse.json({ error: parentCheck.error }, { status: 400 });
        }

        const accountTypeCheck = validateAccountTypeForLevel(level, accountType as AccountType | undefined);
        if (!accountTypeCheck.ok) {
            return NextResponse.json({ error: accountTypeCheck.error }, { status: 400 });
        }

        // Create the organisation
        const organisation = await prisma.organisation.create({
            data: {
                id: crypto.randomUUID(),
                name,
                level,
                parentId: parentId || null,
                accountType: accountTypeCheck.accountType,
                updatedAt: new Date(),
            },
        });

        // Assign the holder/leader role if one was selected
        let leaderRole: Role | null = null;
        if (normalizedLeaderId && leader) {
            leaderRole = getLeaderRoleForLevel(level);

            // Create UserRole for the leader
            const userRole = await prisma.userRole.create({
                data: {
                    id: crypto.randomUUID(),
                    userId: normalizedLeaderId,
                    role: leaderRole,
                    organisationId: organisation.id,
                    updatedAt: new Date(),
                },
            });

            // Update the leader's organisationId and activeRole if this is their first role
            const isFirstRole = leader.userRoles.length === 0;
            await prisma.user.update({
                where: { id: normalizedLeaderId },
                data: {
                    organisationId: isFirstRole ? organisation.id : leader.organisationId,
                    activeRole: isFirstRole ? leaderRole : leader.activeRole,
                    activeUserRoleId: isFirstRole ? userRole.id : leader.activeUserRoleId,
                    updatedAt: new Date(),
                },
            });

            // Send welcome email on first role assignment (sign in with FLC account)
            if (isFirstRole && leader.email && isEmailConfigured()) {
                const baseUrl = (process.env.NEXTAUTH_URL || process.env.APP_URL || '').replace(/\/+$/, '');
                const { subject, html } = generateFirstRoleAssignmentEmail({
                    userName: leader.name || leader.email,
                    role: leaderRole,
                    organisation: name,
                    loginUrl: `${baseUrl}/auth/login`,
                });
                await sendEmail({ to: leader.email, subject, html }).catch(() => false);
            }
        }

        // Handle admin assignment if provided
        let adminRole = null;
        if (resolvedAdminId && admin) {
            adminRole = getAdminRoleForLevel(level);
            
            if (adminRole) {
                // Create UserRole for the admin
                const adminUserRole = await prisma.userRole.create({
                    data: {
                        id: crypto.randomUUID(),
                        userId: resolvedAdminId,
                        role: adminRole,
                        organisationId: organisation.id,
                        updatedAt: new Date(),
                    },
                });

                // Update the admin's user record
                const isAdminFirstRole = admin.userRoles.length === 0;
                await prisma.user.update({
                    where: { id: resolvedAdminId },
                    data: {
                        organisationId: isAdminFirstRole ? organisation.id : admin.organisationId,
                        activeRole: isAdminFirstRole ? adminRole : admin.activeRole,
                        activeUserRoleId: isAdminFirstRole ? adminUserRole.id : admin.activeUserRoleId,
                        updatedAt: new Date(),
                    },
                });

                if (isAdminFirstRole && admin.email && isEmailConfigured()) {
                    const baseUrl = (process.env.NEXTAUTH_URL || process.env.APP_URL || '').replace(/\/+$/, '');
                    const { subject, html } = generateFirstRoleAssignmentEmail({
                        userName: admin.name || admin.email,
                        role: adminRole,
                        organisation: name,
                        loginUrl: `${baseUrl}/auth/login`,
                    });
                    await sendEmail({ to: admin.email, subject, html }).catch(() => false);
                }
            }
        }

        // Create audit log
        await prisma.auditLog.create({
            data: {
                id: crypto.randomUUID(),
                userId: session.user.id,
                actionType: 'CREATE',
                entityType: 'Organisation',
                entityId: organisation.id,
                afterData: { name, level, parentId, leaderId: normalizedLeaderId, leaderRole, adminId: resolvedAdminId || null, adminRole },
                description: leader
                    ? `Created ${isBankAccount(level) ? 'account' : 'organisation'} ${name} with ${leader.name || leader.email} as ${leaderRole}${admin ? ` and ${admin.name || admin.email} as ${adminRole}` : ''}`
                    : `Created account ${name} without a holder${admin ? ` and ${admin.name || admin.email} as ${adminRole}` : ''}`,
            },
        });

        return NextResponse.json(organisation);
    } catch (error) {
        if (error instanceof FlcGraphError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        return new NextResponse('Internal Error', { status: 500 });
    }
}
