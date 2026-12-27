import { NextRequest, NextResponse } from 'next/server';
import { checkRateLimit, rateLimits, getClientIp, rateLimitResponse } from '@/lib/rate-limit';

/**
 * Password reset is owned by the auth lambda. This route proxies the request
 * to the lambda's POST /forgot-password (which sends its own reset link) and
 * relays the response. The lambda only accepts email addresses.
 */
export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    const rl = checkRateLimit(`forgot-password:${ip}`, rateLimits.forgotPassword);
    if (!rl.success) {
      return rateLimitResponse(rl);
    }

    const body = await request.json();
    const email = String(body.email ?? body.identifier ?? '').trim().toLowerCase();

    if (!email || !email.includes('@')) {
      return NextResponse.json(
        { error: 'Please enter the email address associated with your account.' },
        { status: 400 }
      );
    }

    // Read at runtime so Cloudflare Workers secrets are always picked up.
    const authApiUrl = process.env.AUTH_API_URL?.trim().replace(/\/+$/, '').replace(/\/login$/i, '');
    const authApiKey = process.env.AUTH_API_KEY;

    if (!authApiUrl) {
      console.error('AUTH_API_URL is not configured');
      return NextResponse.json(
        { error: 'An error occurred while processing your request' },
        { status: 500 }
      );
    }

    const res = await fetch(`${authApiUrl}/forgot-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authApiKey ? { 'x-api-key': authApiKey } : {}),
      },
      body: JSON.stringify({ email }),
    });

    const data = await res.json().catch(() => null);

    if (!res.ok) {
      // Don't leak lambda internals; relay a generic message.
      return NextResponse.json(
        { error: data?.error || 'An error occurred while processing your request' },
        { status: res.status }
      );
    }

    // Lambda returns a non-enumerating success message; relay it.
    return NextResponse.json({
      message:
        data?.message ||
        'If an account exists with this email, password reset instructions have been sent.',
    });
  } catch (error) {
    console.error('Forgot-password proxy failed:', error);
    return NextResponse.json(
      { error: 'An error occurred while processing your request' },
      { status: 500 }
    );
  }
}
