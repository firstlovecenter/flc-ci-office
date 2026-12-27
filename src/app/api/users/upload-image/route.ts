import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST() {
    return NextResponse.json(
        { error: 'Profile photos are managed in the FLC Directory and synced automatically.' },
        { status: 403 },
    );
}
