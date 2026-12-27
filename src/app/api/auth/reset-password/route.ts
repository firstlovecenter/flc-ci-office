import { NextRequest, NextResponse } from 'next/server';
import { validatePassword } from '@/lib/password-validation';
import { checkRateLimit, rateLimits, getClientIp, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: NextRequest) {
  try {
    // Rate limit: 5 attempts per 15 minutes per IP
    const ip = getClientIp(request);
    const rl = checkRateLimit(`reset-password:${ip}`, rateLimits.resetPassword);
    if (!rl.success) {
      return rateLimitResponse(rl);
    }

    const body = await request.json();
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const newPassword =
      typeof body?.newPassword === 'string'
        ? body.newPassword
        : typeof body?.password === 'string'
          ? body.password
          : '';

    if (!token || !newPassword) {
      return NextResponse.json(
        { error: 'Reset token and new password are required' },
        { status: 400 },
      );
    }

    const passwordCheck = validatePassword(newPassword);
    if (!passwordCheck.valid) {
      return NextResponse.json(
        { error: passwordCheck.errors.join('. ') },
        { status: 400 },
      );
    }

    // Read at runtime so Cloudflare Workers secrets are always picked up.
    const authApiUrl = process.env.AUTH_API_URL?.trim().replace(/\/+$/, '').replace(/\/login$/i, '');
    const authApiKey = process.env.AUTH_API_KEY;

    if (!authApiUrl) {
      console.error('AUTH_API_URL is not configured');
      return NextResponse.json(
        { error: 'Password reset service is not configured.' },
        { status: 503 },
      );
    }

    const upstream = await fetch(`${authApiUrl}/reset-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authApiKey ? { 'x-api-key': authApiKey } : {}),
      },
      body: JSON.stringify({ token, newPassword }),
    });

    const data = await upstream.json().catch(() => null);

    if (!upstream.ok) {
      const errorMessage =
        (data && typeof data.error === 'string' && data.error) ||
        (data && typeof data.message === 'string' && data.message) ||
        'Invalid or expired reset link. Please request a new one.';
      return NextResponse.json(
        { error: errorMessage },
        { status: upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502 },
      );
    }

    return NextResponse.json({
      message:
        (data && typeof data.message === 'string' && data.message) ||
        'Password has been reset successfully. You can now sign in with your new password.',
    });
  } catch (error) {
    console.error('Reset password proxy error:', error);
    return NextResponse.json(
      { error: 'An error occurred while resetting your password' },
      { status: 500 },
    );
  }
}
