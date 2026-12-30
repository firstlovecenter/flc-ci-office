import { NextRequest, NextResponse } from 'next/server';
import { getApiSession, getFlcAccessToken } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import {
  autoSyncUserFromGraph,
  FlcGraphError,
  getGraphMemberByEmailOrId,
  isFlcGraphConfigured,
  isValidPhoneNumber,
  syncLocalUserWithGraphMember,
  updateGraphMemberPhone,
} from '@/lib/flc-graph';
import crypto from 'crypto';

const PROFILE_SELECT = {
  id: true,
  title: true,
  name: true,
  email: true,
  phone: true,
  image: true,
  graphMemberId: true,
  activeRole: true,
  archived: true,
  organisationId: true,
  organisation: {
    select: {
      id: true,
      name: true,
      level: true,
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
  auditLogs: {
    select: {
      id: true,
      actionType: true,
      description: true,
      timestamp: true,
      ipAddress: true,
    },
    orderBy: {
      timestamp: 'desc' as const,
    },
    take: 50,
  },
  createdAt: true,
  updatedAt: true,
};

async function syncProfileFromGraph(req: NextRequest, userId: string) {
  if (!isFlcGraphConfigured()) {
    return NextResponse.json(
      { error: 'FLC Member Directory is not configured.' },
      { status: 503 },
    );
  }
  const flcAccessToken = await getFlcAccessToken(req);
  if (!flcAccessToken) {
    return NextResponse.json(
      { error: 'Please sign in again to sync your profile from the FLC Directory.' },
      { status: 401 },
    );
  }

  const currentUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, title: true, image: true, phone: true, graphMemberId: true },
  });
  if (!currentUser) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }

  const graphMember = await getGraphMemberByEmailOrId(
    { id: currentUser.graphMemberId ?? undefined, email: currentUser.email },
    flcAccessToken,
  );
  if (!graphMember) {
    return NextResponse.json(
      { error: 'Could not find your profile in the FLC Directory.' },
      { status: 404 },
    );
  }

  const { user: updated, emailConflict } = await syncLocalUserWithGraphMember(
    currentUser,
    graphMember,
    { select: PROFILE_SELECT },
  );

  return NextResponse.json({ ...updated, emailConflict });
}

// Get user profile (automatically refreshes from FLC Member Graph when stale)
export async function GET(req: NextRequest) {
  try {
    const session = await getApiSession();

    if (!session?.user?.id) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: PROFILE_SELECT,
    });

    if (!user) {
      return new NextResponse('User not found', { status: 404 });
    }

    const flcAccessToken = await getFlcAccessToken(req);
    const refreshed = await autoSyncUserFromGraph(user, flcAccessToken, {
      select: PROFILE_SELECT,
    });

    return NextResponse.json(refreshed ?? user);
  } catch {
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}

// Sync caller's own profile from FLC Member Graph
export async function POST(req: NextRequest) {
  try {
    const session = await getApiSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return await syncProfileFromGraph(req, session.user.id);
  } catch (error) {
    if (error instanceof FlcGraphError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'Failed to sync profile.' }, { status: 500 });
  }
}

// Update phone number (synced to FLC Identity Graph) or trigger Graph profile sync
export async function PATCH(req: NextRequest) {
  try {
    const session = await getApiSession();

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();

    if (body?.syncFromGraph === true) {
      return await syncProfileFromGraph(req, session.user.id);
    }

    const { name, image, email, title, phone } = body;

    const currentUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        name: true,
        title: true,
        email: true,
        phone: true,
        image: true,
        graphMemberId: true,
      },
    });

    if (!currentUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // Reject local edits to FLC Directory identity fields
    const identityChanged =
      (name !== undefined && String(name ?? '').trim() !== (currentUser.name ?? '').trim()) ||
      (title !== undefined && String(title ?? '').trim() !== (currentUser.title ?? '').trim()) ||
      (email !== undefined && String(email ?? '').trim().toLowerCase() !== currentUser.email.toLowerCase()) ||
      (image !== undefined && (String(image ?? '').trim() || null) !== (currentUser.image ?? null));

    if (identityChanged) {
      return NextResponse.json(
        { error: 'Name, email, and profile photo are synced from the FLC Directory.' },
        { status: 400 },
      );
    }

    if (phone === undefined) {
      const profile = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: PROFILE_SELECT,
      });
      return NextResponse.json(profile);
    }

    const trimmedPhone = String(phone ?? '').trim();
    if (!trimmedPhone || !isValidPhoneNumber(trimmedPhone)) {
      return NextResponse.json({ error: 'Invalid phone number format' }, { status: 400 });
    }

    if (trimmedPhone === (currentUser.phone ?? '')) {
      const profile = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: PROFILE_SELECT,
      });
      return NextResponse.json(profile);
    }

    if (!isFlcGraphConfigured()) {
      return NextResponse.json(
        { error: 'FLC Member Directory is not configured.' },
        { status: 503 },
      );
    }

    const flcAccessToken = await getFlcAccessToken(req);
    if (!flcAccessToken) {
      return NextResponse.json(
        { error: 'Please sign in again to update your phone number in the FLC Directory.' },
        { status: 401 },
      );
    }

    // Write back to FLC Identity Graph BEFORE saving locally (fail closed).
    const graphResult = await updateGraphMemberPhone(
      {
        graphMemberId: currentUser.graphMemberId,
        email: currentUser.email,
        phone: trimmedPhone,
      },
      flcAccessToken,
    );

    const updatedUser = await prisma.user.update({
      where: { id: session.user.id },
      data: {
        phone: graphResult.phone,
        graphMemberId: currentUser.graphMemberId || graphResult.graphMemberId,
        updatedAt: new Date(),
      },
      select: PROFILE_SELECT,
    });

    await prisma.auditLog.create({
      data: {
        id: crypto.randomUUID(),
        userId: session.user.id,
        actionType: 'UPDATE',
        entityType: 'User',
        entityId: session.user.id,
        beforeData: { phone: currentUser.phone },
        afterData: { phone: updatedUser.phone },
        description: 'Updated phone number (synced to FLC Directory)',
      },
    });

    return NextResponse.json(updatedUser);
  } catch (error) {
    if (error instanceof FlcGraphError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
