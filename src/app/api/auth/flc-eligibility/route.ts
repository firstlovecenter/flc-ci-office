import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, loadAuthClaimsForRequest } from '@/lib/auth';
import {
  extractBearerToken,
  findActiveUserForFlcIdentity,
  verifyFlcBearerToken,
} from '@/lib/bearer-auth';
import { autoSyncUserFromGraph } from '@/lib/flc-graph';
import { computePermissions } from '@/lib/permissions';
import { getAppCurrency } from '@/lib/currency';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/**
 * Entitlement probe used by FL One (iOS & Android) after FLC Auth sign-in.
 * Returns `{ eligible: false }` when a valid FLC member has no active CI Office
 * role, so FL One hides the CI Office workspace pill cleanly.
 */
export async function GET(request: NextRequest) {
  try {
    let dbUserId: string | null = null;
    let flcBearerToken: string | null = null;
    const authHeader = request.headers.get('authorization');

    if (authHeader && /^bearer\s+/i.test(authHeader.trim())) {
      const token = extractBearerToken(authHeader);
      if (!token) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const verified = await verifyFlcBearerToken(token);
      if (!verified) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const found = await findActiveUserForFlcIdentity(verified);
      if (!found) {
        return NextResponse.json(
          { eligible: false },
          { headers: { 'Cache-Control': 'private, no-store, no-cache, must-revalidate' } },
        );
      }
      dbUserId = found.id;
      flcBearerToken = token;
    } else {
      const session = await getServerSession(authOptions);
      if (!session?.user?.id) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      dbUserId = session.user.id;
    }

    const dbUser = await prisma.user.findUnique({
      where: { id: dbUserId },
      include: {
        organisation: { select: { id: true, name: true, level: true, accountType: true } },
        activeUserRole: {
          include: {
            organisation: { select: { id: true, name: true, level: true, accountType: true } },
          },
        },
        userRoles: {
          include: {
            organisation: { select: { id: true, name: true, level: true, accountType: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!dbUser || dbUser.archived) {
      return NextResponse.json(
        { eligible: false },
        { headers: { 'Cache-Control': 'private, no-store, no-cache, must-revalidate' } },
      );
    }

    const isSuperUser =
      dbUser.activeRole === 'SUPERADMIN' || dbUser.activeRole === 'DENOMINATION_ADMIN';
    if (!isSuperUser && dbUser.userRoles.length === 0) {
      return NextResponse.json(
        { eligible: false },
        { headers: { 'Cache-Control': 'private, no-store, no-cache, must-revalidate' } },
      );
    }

    const syncedFields = flcBearerToken
      ? await autoSyncUserFromGraph(dbUser, flcBearerToken, {
          select: { name: true, title: true, email: true, phone: true, image: true, graphMemberId: true },
        })
      : null;

    const claims = await loadAuthClaimsForRequest(dbUser.id);
    const permissions = computePermissions(claims.role, claims.roles);
    const currency = await getAppCurrency();

    return NextResponse.json(
      {
        eligible: true,
        user: {
          id: dbUser.id,
          name: syncedFields?.name ?? dbUser.name,
          title: syncedFields ? syncedFields.title : dbUser.title,
          email: syncedFields?.email ?? dbUser.email,
          phone: syncedFields ? syncedFields.phone : dbUser.phone,
          image: syncedFields ? syncedFields.image : dbUser.image,
          role: claims.role,
          roles: claims.roles,
          organisationId: claims.organisationId ?? null,
          organisationLevel: claims.organisationLevel ?? null,
          organisationName: claims.organisationName ?? null,
          activeUserRoleId: claims.activeUserRoleId,
          userRoles: dbUser.userRoles.map((ur) => ({
            id: ur.id,
            role: ur.role,
            organisationId: ur.organisationId,
            organisationName: ur.organisation?.name ?? null,
            organisationLevel: ur.organisation?.level ?? null,
            accountType: ur.organisation?.accountType ?? null,
          })),
        },
        permissions,
        currency: currency ? { code: currency.code, symbol: currency.symbol } : { code: 'GHS', symbol: '₵' },
      },
      { headers: { 'Cache-Control': 'private, no-store, no-cache, must-revalidate' } },
    );
  } catch (error) {
    console.error('[flc-eligibility] error:', error);
    return NextResponse.json({ error: 'Failed to check eligibility' }, { status: 500 });
  }
}
