import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, getFlcAccessToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import {
  FlcGraphError,
  isFlcGraphConfigured,
  searchGraphMembers,
} from '@/lib/flc-graph';

export const dynamic = 'force-dynamic';

const ADMIN_ROLES = ['SUPERADMIN', 'DENOMINATION_ADMIN', 'OVERSIGHT_ADMIN', 'CAMPUS_ADMIN'];

export async function GET(request: Request) {
  const session = await getServerSession(authOptions);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!ADMIN_ROLES.includes(session.user.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  const rawLimit = Number(searchParams.get('limit') || '15');
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 30)) : 15;

  if (q.length < 2) {
    return NextResponse.json([]);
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
      { error: 'Please sign out and sign in again to search the FLC directory.' },
      { status: 401 },
    );
  }

  try {
    const members = await searchGraphMembers(q, flcAccessToken, limit);
    if (members.length === 0) {
      return NextResponse.json([]);
    }

    const ids = members.map((m) => m.id);
    const emails = members.map((m) => m.email);
    const existingUsers = await prisma.user.findMany({
      where: {
        OR: [
          { graphMemberId: { in: ids } },
          { email: { in: emails } },
        ],
      },
      select: { id: true, graphMemberId: true, email: true },
    });

    const byGraphId = new Map<string, string>();
    const byEmail = new Map<string, string>();
    for (const u of existingUsers) {
      if (u.graphMemberId) byGraphId.set(u.graphMemberId, u.id);
      byEmail.set(u.email.toLowerCase(), u.id);
    }

    return NextResponse.json(
      members.map((m) => ({
        ...m,
        localUserId: byGraphId.get(m.id) ?? byEmail.get(m.email) ?? null,
      })),
    );
  } catch (err) {
    if (err instanceof FlcGraphError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('FLC Graph member search error:', err);
    return NextResponse.json({ error: 'Failed to search FLC Directory.' }, { status: 500 });
  }
}
