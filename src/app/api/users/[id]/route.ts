import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getApiSession, getFlcAccessToken } from '@/lib/auth';
import crypto from 'crypto';
import { sendEmail, isEmailConfigured } from '@/lib/email';
import { generateFirstRoleAssignmentEmail } from '@/lib/email-templates';
import { canManageUser, canAssignRole, ROLE_HIERARCHY } from '@/lib/roles';
import { getDescendantOrganisationIds } from '@/lib/organisations';
import {
    autoSyncUserFromGraph,
    FlcGraphError,
    getGraphMemberByEmailOrId,
    isFlcGraphConfigured,
    isValidPhoneNumber,
    syncLocalUserWithGraphMember,
    updateGraphMemberPhone,
} from '@/lib/flc-graph';
import type { Role } from '@prisma/client';
import { validateRoleAssignment } from '@/lib/roleValidation';

// GET - Fetch a single user by ID
export async function GET(
    request: Request,
    context: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const adminRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN', 'STREAM_ADMIN', 'COUNCIL_ADMIN'];
        if (!adminRoles.includes(session.user.role)) {
            return NextResponse.json(
                { error: 'Admin role required' },
                { status: 403 }
            );
        }

        const params = await context.params;
        const userId = params.id;
        
        if (!adminRoles.includes(session.user.role)) {
            return NextResponse.json(
                { error: 'Admin role required' },
                { status: 403 }
            );
        }

        // Get the user
        const user = await prisma.user.findUnique({
            where: { id: userId },
            include: { organisation: {
                    select: {
                        id: true,
                        name: true,
                        level: true,
                    },
                },
                userRoles: {
                    include: { organisation: {
                            select: {
                                id: true,
                                name: true,
                                level: true,
                            },
                        },
                    },
                },
                auditLogs: {
                    select: {
                        id: true,
                        actionType: true,
                        description: true,
                        timestamp: true,
                        ipAddress: true,
                    },
                    orderBy: {
                        timestamp: 'desc',
                    },
                    take: 50,
                },
            },
        });

        if (!user) {
            return NextResponse.json(
                { error: 'User not found' },
                { status: 404 }
            );
        }

        // For non-superadmins, verify they can access this user
        if (session.user.role !== 'SUPERADMIN') {
            const filterOrganisationId = session.user.activeUserRole?.organisationId || session.user.organisationId;
            
            if (!filterOrganisationId) {
                return NextResponse.json(
                    { error: 'No church assigned' },
                    { status: 403 }
                );
            }

            // Get all organisations this admin oversees
            const allowedOrganisationIds = await getDescendantOrganisationIds(filterOrganisationId);
            
            // Check if user is in admin's organisation hierarchy
            if (user.organisationId && !allowedOrganisationIds.includes(user.organisationId)) {
                return NextResponse.json(
                    { error: 'Cannot view users outside your church hierarchy' },
                    { status: 403 }
                );
            }
        }

        const flcAccessToken = await getFlcAccessToken(request);
        const synced = await autoSyncUserFromGraph(user, flcAccessToken, {
            select: {
                name: true,
                title: true,
                image: true,
                phone: true,
                email: true,
                graphMemberId: true,
            },
        });

        // Remove password from response
        const { password: _, ...userWithoutPassword } = user;

        return NextResponse.json(synced ? { ...userWithoutPassword, ...synced } : userWithoutPassword);
    } catch (error) {
        return NextResponse.json(
            { error: 'Failed to fetch user' },
            { status: 500 }
        );
    }
}

export async function PUT(
    request: Request,
    context: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const params = await context.params;
        const body = await request.json();
        const { title, name, email, phone, image, roleOrganisationPairs } = body;
        const userId = params.id;

        // Check if user has admin role
        const adminRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN', 'STREAM_ADMIN', 'COUNCIL_ADMIN'];
        if (!adminRoles.includes(session.user.role)) {
            return NextResponse.json(
                { error: 'Admin role required' },
                { status: 403 }
            );
        }

        // Get the user being edited
        const targetUser = await prisma.user.findUnique({
            where: { id: userId },
            include: { organisation: true,
                userRoles: {
                    include: { organisation: true,
                    },
                },
            },
        });

        if (!targetUser) {
            return NextResponse.json(
                { error: 'User not found' },
                { status: 404 }
            );
        }

        // Reject local edits to FLC Directory identity fields
        const identityChanged =
            (name !== undefined && String(name ?? '').trim() !== (targetUser.name ?? '').trim()) ||
            (title !== undefined && String(title ?? '').trim() !== (targetUser.title ?? '').trim()) ||
            (email !== undefined && String(email ?? '').trim().toLowerCase() !== targetUser.email.toLowerCase()) ||
            (image !== undefined && (String(image ?? '').trim() || null) !== (targetUser.image ?? null));

        if (identityChanged) {
            return NextResponse.json(
                { error: 'Name, title, email, and photo are managed in the FLC Directory and cannot be edited here.' },
                { status: 400 }
            );
        }

        // Extract unique roles and organisations for validation
        const userRoles: string[] | undefined = roleOrganisationPairs ? Array.from(new Set(roleOrganisationPairs.map((pair: any) => pair.role as string))) : undefined;
        const firstDept = roleOrganisationPairs?.[0]?.organisationId;

        // Validate role assignments if roles are being updated
        if (userRoles) {
            const validation = await validateRoleAssignment(userId, userRoles, firstDept, targetUser.email);
            if (!validation.valid) {
                return NextResponse.json({ error: validation.error }, { status: 400 });
            }
        }

        // Check if admin can manage this user based on role hierarchy
        // For users with multiple roles, check against their highest role
        const targetUserRoles = targetUser.userRoles.map(ur => ur.role).filter((r): r is Role => r !== null);
        const targetUserHighestRole = targetUser.activeRole || targetUserRoles[0] || 'COUNCIL_LEADER';
        if (!canManageUser(session.user.role, targetUserHighestRole)) {
            return NextResponse.json(
                { error: 'You cannot manage users with equal or higher roles' },
                { status: 403 }
            );
        }

        // For non-superadmins, verify organisation access
        if (session.user.role !== 'SUPERADMIN') {
            const filterOrganisationId = session.user.activeUserRole?.organisationId || session.user.organisationId;
            
            if (!filterOrganisationId) {
                return NextResponse.json(
                    { error: 'No church assigned' },
                    { status: 403 }
                );
            }

            // Get all organisations this admin oversees
            const allowedOrganisationIds = await getDescendantOrganisationIds(filterOrganisationId);
            
            // Check current user's organisation
            if (targetUser.organisationId && !allowedOrganisationIds.includes(targetUser.organisationId)) {
                return NextResponse.json(
                    { error: 'Cannot manage users outside your church hierarchy' },
                    { status: 403 }
                );
            }

            // Check target organisations (if being changed)
            if (roleOrganisationPairs) {
                for (const pair of roleOrganisationPairs) {
                    if (!allowedOrganisationIds.includes(pair.organisationId)) {
                        return NextResponse.json(
                            { error: 'Cannot assign user to a church outside your hierarchy' },
                            { status: 403 }
                        );
                    }
                }
            }
        }

        // Check if admin can assign the new roles
        if (userRoles) {
            for (const role of userRoles) {
                if (!canAssignRole(session.user.role, role)) {
                    return NextResponse.json(
                        { error: `You cannot assign the role: ${role}` },
                        { status: 403 }
                    );
                }
            }
        }

        // Prepare update data (only phone + role/org fields may be updated here)
        const updateData: any = {
            updatedAt: new Date(),
        };

        let phoneChanged = false;
        if (phone !== undefined) {
            const trimmedPhone = String(phone ?? '').trim();
            if (!trimmedPhone) {
                return NextResponse.json(
                    { error: 'Phone number cannot be empty' },
                    { status: 400 }
                );
            }
            if (!isValidPhoneNumber(trimmedPhone)) {
                return NextResponse.json(
                    { error: 'Invalid phone number format' },
                    { status: 400 }
                );
            }

            if (trimmedPhone !== (targetUser.phone ?? '')) {
                if (!isFlcGraphConfigured()) {
                    return NextResponse.json(
                        { error: 'FLC Member Directory is not configured.' },
                        { status: 503 }
                    );
                }
                const flcAccessToken = await getFlcAccessToken(request);
                if (!flcAccessToken) {
                    return NextResponse.json(
                        { error: 'Please sign in again to update phone numbers in the FLC Directory.' },
                        { status: 401 }
                    );
                }

                // Write back to FLC Identity Graph BEFORE saving locally (fail closed).
                const graphResult = await updateGraphMemberPhone(
                    {
                        graphMemberId: targetUser.graphMemberId,
                        email: targetUser.email,
                        phone: trimmedPhone,
                    },
                    flcAccessToken,
                );
                updateData.phone = graphResult.phone;
                if (!targetUser.graphMemberId) {
                    updateData.graphMemberId = graphResult.graphMemberId;
                }
                phoneChanged = true;
            }
        }

        // Update backward compatibility fields if role-organisation pairs are provided
        if (roleOrganisationPairs && roleOrganisationPairs.length > 0 && userRoles && userRoles.length > 0) {
            updateData.roles = userRoles;
            updateData.activeRole = userRoles[0];
            updateData.organisationId = firstDept;
        }

        // Update the user
        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: updateData,
            include: { organisation: true,
            },
        });

        // Handle UserRole updates if role-organisation pairs are provided
        if (roleOrganisationPairs !== undefined) {
            // Get existing roles to determine if this is first assignment or removal
            const existingUserRoles = await prisma.userRole.findMany({
                where: { userId: userId },
            });
            const hadRolesBefore = existingUserRoles.length > 0;
            const hasRolesNow = roleOrganisationPairs.length > 0;
            
            // First role assignment: never had roles before AND getting roles now
            const isFirstRoleAssignment = !hadRolesBefore && hasRolesNow;
            
            // Re-assignment: had roles, then removed (0 roles), now getting roles again
            const isReassignmentAfterRemoval = hadRolesBefore && hasRolesNow;

            // Delete existing UserRole entries
            await prisma.userRole.deleteMany({
                where: { userId: userId },
            });

            if (hasRolesNow) {
                // Create new UserRole entries
                await prisma.userRole.createMany({
                    data: roleOrganisationPairs.map((pair: any) => ({
                        id: crypto.randomUUID(),
                        userId: userId,
                        role: pair.role,
                        organisationId: pair.organisationId,
                        updatedAt: new Date(),
                    })),
                });

                // Set the first UserRole as active
                const firstUserRole = await prisma.userRole.findFirst({
                    where: { userId: userId },
                    orderBy: { createdAt: 'asc' },
                });

                if (firstUserRole) {
                    await prisma.user.update({
                        where: { id: userId },
                        data: { activeUserRoleId: firstUserRole.id },
                    });
                }
            } else {
                // All roles removed - access is revoked automatically by fail-closed session checks
                await prisma.user.update({
                    where: { id: userId },
                    data: {
                        activeUserRoleId: null,
                        activeRole: null,
                        organisationId: null,
                    },
                });
            }

            // Send welcome email on first role assignment (sign in with FLC account)
            if (hasRolesNow && isFirstRoleAssignment) {
                try {
                    const targetEmail = targetUser.email;
                    const baseUrl = (process.env.NEXTAUTH_URL || process.env.APP_URL || '').replace(/\/+$/, '');
                    const loginUrl = `${baseUrl}/auth/login`;
                    const primaryRolePair = roleOrganisationPairs[0];
                    const organisation = await prisma.organisation.findUnique({
                        where: { id: primaryRolePair.organisationId },
                        select: { name: true },
                    });

                    if (targetEmail && isEmailConfigured()) {
                        const { subject, html } = generateFirstRoleAssignmentEmail({
                            userName: targetUser.name || targetEmail,
                            role: primaryRolePair.role,
                            organisation: organisation?.name || 'Unknown church',
                            loginUrl,
                        });
                        await sendEmail({ to: targetEmail, subject, html }).catch(() => false);
                    }
                } catch (notificationError) {
                    console.error('Failed to send welcome email:', notificationError);
                }
            }
        }

        // Remove password from response
        const { password: _, ...userWithoutPassword } = updatedUser;

        // Audit phone changes for all admins; other user updates follow existing convention
        if (phoneChanged || session.user.role !== 'SUPERADMIN') {
            await prisma.auditLog.create({
                data: {
                    id: crypto.randomUUID(),
                    userId: session.user.id,
                    actionType: 'UPDATE',
                    entityType: 'User',
                    entityId: updatedUser.id,
                    beforeData: phoneChanged ? { phone: targetUser.phone } : undefined,
                    afterData: phoneChanged
                        ? { phone: updatedUser.phone, roleOrganisationPairs }
                        : { roleOrganisationPairs },
                    description: phoneChanged ? 'Updated phone number (synced to FLC Directory)' : '',
                },
            });
        }

        return NextResponse.json(userWithoutPassword);
    } catch (error) {
        if (error instanceof FlcGraphError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        return NextResponse.json(
            { error: 'Failed to update user. Please try again.' },
            { status: 500 }
        );
    }
}

export async function DELETE(
    request: Request,
    context: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const params = await context.params;
        const userId = params.id;

        // Only SUPERADMIN can permanently delete users
        if (session.user.role !== 'SUPERADMIN') {
            return NextResponse.json(
                { error: 'Only SUPERADMIN can permanently delete users. Use archive instead.' },
                { status: 403 }
            );
        }

        // Prevent deleting yourself
        if (userId === session.user.id) {
            return NextResponse.json(
                { error: 'You cannot delete your own account' },
                { status: 400 }
            );
        }

        // Get the user being deleted
        const targetUser = await prisma.user.findUnique({
            where: { id: userId },
            include: { organisation: true },
        });

        if (!targetUser) {
            return NextResponse.json(
                { error: 'User not found' },
                { status: 404 }
            );
        }

        // Check if user has been involved in any transactions
        const transactionCount = await prisma.transaction.count({
            where: {
                OR: [
                    { userId: userId },
                    { approvedBy: userId },
                    { rejectedBy: userId },
                ],
            },
        });

        if (transactionCount > 0) {
            return NextResponse.json(
                { error: `This user has been involved in ${transactionCount} transaction(s) and cannot be deleted. Please archive the user instead to preserve transaction history.` },
                { status: 400 }
            );
        }

        // Delete the user permanently (SUPERADMIN only)
        await prisma.user.delete({
            where: { id: userId },
        });

        // SUPERADMIN deletions are not logged to audit log

        return NextResponse.json({ success: true });
    } catch (error) {
        return NextResponse.json(
            { error: 'Failed to delete user. Please try again.' },
            { status: 500 }
        );
    }
}

export async function PATCH(
    request: Request,
    context: { params: Promise<{ id: string }> }
) {
    const session = await getApiSession();

    if (!session) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const params = await context.params;
        const body = await request.json();
        const { archived, syncFromGraph } = body;
        const userId = params.id;

        // Check if user has admin role
        const adminRoles = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];
        if (!adminRoles.includes(session.user.role)) {
            return NextResponse.json(
                { error: 'Admin role required' },
                { status: 403 }
            );
        }

        if (!syncFromGraph && userId === session.user.id) {
            return NextResponse.json(
                { error: 'You cannot archive your own account' },
                { status: 400 }
            );
        }

        const targetUser = await prisma.user.findUnique({
            where: { id: userId },
            include: { organisation: true,
                userRoles: true,
            },
        });

        if (!targetUser) {
            return NextResponse.json(
                { error: 'User not found' },
                { status: 404 }
            );
        }

        const targetUserRoles = targetUser.userRoles.map(ur => ur.role).filter((r): r is Role => r !== null);
        const targetHighestRole = targetUserRoles.length > 0
            ? targetUserRoles.reduce((highest, role) => {
                const highestLevel = ROLE_HIERARCHY[highest] || 999;
                const roleLevel = ROLE_HIERARCHY[role] || 999;
                return roleLevel < highestLevel ? role : highest;
              }, targetUserRoles[0])
            : targetUser.activeRole || 'COUNCIL_LEADER';

        if (!syncFromGraph || userId !== session.user.id) {
            if (!canManageUser(session.user.role, targetHighestRole)) {
                return NextResponse.json(
                    { error: syncFromGraph ? 'You cannot sync users with equal or higher roles' : 'You cannot archive users with equal or higher roles' },
                    { status: 403 }
                );
            }
        }

        if (session.user.role !== 'SUPERADMIN') {
            const filterOrganisationId = session.user.activeUserRole?.organisationId || session.user.organisationId;
            if (!filterOrganisationId) {
                return NextResponse.json(
                    { error: 'No church assigned' },
                    { status: 403 }
                );
            }
            const allowedOrganisationIds = await getDescendantOrganisationIds(filterOrganisationId);
            if (targetUser.organisationId && !allowedOrganisationIds.includes(targetUser.organisationId)) {
                return NextResponse.json(
                    { error: 'Cannot manage users outside your church hierarchy' },
                    { status: 403 }
                );
            }
        }

        if (syncFromGraph === true) {
            if (!isFlcGraphConfigured()) {
                return NextResponse.json(
                    { error: 'FLC Member Directory is not configured.' },
                    { status: 503 }
                );
            }
            const flcAccessToken = await getFlcAccessToken(request);
            if (!flcAccessToken) {
                return NextResponse.json(
                    { error: 'Please sign in again to sync from the FLC Directory.' },
                    { status: 401 }
                );
            }

            const graphMember = await getGraphMemberByEmailOrId(
                { id: targetUser.graphMemberId ?? undefined, email: targetUser.email },
                flcAccessToken,
            );
            if (!graphMember) {
                return NextResponse.json(
                    { error: 'Could not find this user in the FLC Directory.' },
                    { status: 404 }
                );
            }

            const { user: syncedUser, emailConflict } = await syncLocalUserWithGraphMember(
                targetUser,
                graphMember,
                { include: { organisation: true } },
            );

            const { password: _, ...userWithoutPassword } = syncedUser;
            return NextResponse.json({ ...userWithoutPassword, emailConflict });
        }

        // Update archived status
        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: { archived },
            include: { organisation: true },
        });

        const { password: _, ...userWithoutPassword } = updatedUser;

        if (session.user.role !== 'SUPERADMIN') {
            await prisma.auditLog.create({
                data: {
                    id: crypto.randomUUID(),
                    userId: session.user.id,
                    actionType: 'UPDATE',
                    entityType: 'User',
                    entityId: userId,
                    afterData: { archived },
                },
            });
        }

        return NextResponse.json(userWithoutPassword);
    } catch (error) {
        if (error instanceof FlcGraphError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        return NextResponse.json(
            { error: 'Failed to update user. Please try again.' },
            { status: 500 }
        );
    }
}
