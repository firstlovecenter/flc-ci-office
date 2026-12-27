import crypto from 'crypto';
import type { Session } from 'next-auth';
import { prisma } from '@/lib/prisma';

export interface VerifiedFlcToken {
  userId: string | null;
  email: string | null;
  expMs: number;
}

interface CacheEntry {
  verified: VerifiedFlcToken;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_EXP_MS = 60 * 60 * 1000;

const tokenCache = new Map<string, CacheEntry>();

export function clearBearerTokenCache(): void {
  tokenCache.clear();
}

export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!/^bearer\s+/i.test(trimmed)) return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
    const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function pruneCache(): void {
  if (tokenCache.size < MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [k, entry] of tokenCache) {
    if (entry.expiresAt <= now) tokenCache.delete(k);
  }
  while (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (!oldest) break;
    tokenCache.delete(oldest);
  }
}

/**
 * Verifies an FLC Auth JWT by checking structure/expiry locally, then
 * validating the signature and revocation state against `MEMBER_GRAPHQL_URL`
 * (cached briefly by SHA-256 digest so native screens stay snappy).
 */
export async function verifyFlcBearerToken(token: string): Promise<VerifiedFlcToken | null> {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;

  const now = Date.now();
  const expMs = typeof payload.exp === 'number' ? payload.exp * 1000 : now + DEFAULT_EXP_MS;
  if (expMs <= now) return null;

  const digest = hashToken(token);
  const cached = tokenCache.get(digest);
  if (cached && cached.expiresAt > now) {
    return cached.verified;
  }
  if (cached) {
    tokenCache.delete(digest);
  }

  const endpoint = process.env.MEMBER_GRAPHQL_URL?.trim();
  if (!endpoint) {
    console.error('MEMBER_GRAPHQL_URL is not configured for Bearer JWT verification');
    return null;
  }

  const payloadUserId =
    (typeof payload.userId === 'string' && payload.userId.trim()) ||
    (typeof payload.sub === 'string' && payload.sub.trim()) ||
    null;
  const payloadEmail =
    typeof payload.email === 'string' && payload.email.trim()
      ? payload.email.trim().toLowerCase()
      : null;

  const query = payloadUserId
    ? `query VerifyBearerById($id: ID!) { members(where: { id: { eq: $id } }, limit: 1) { id email } }`
    : `query VerifyBearer { members(limit: 1) { id } }`;
  const variables = payloadUserId ? { id: payloadUserId } : {};

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) return null;

    const body = (await response.json()) as {
      data?: { members?: Array<{ id?: string | null; email?: string | null }> };
      errors?: unknown[];
    };

    if (Array.isArray(body.errors) && body.errors.length > 0) {
      return null;
    }

    const member = payloadUserId && Array.isArray(body.data?.members) ? body.data?.members[0] : null;
    const verified: VerifiedFlcToken = {
      userId: (typeof member?.id === 'string' && member.id.trim()) || payloadUserId,
      email:
        (typeof member?.email === 'string' && member.email.trim().toLowerCase()) ||
        payloadEmail,
      expMs,
    };

    const ttl = Math.min(expMs - now, MAX_CACHE_TTL_MS);
    if (ttl > 0) {
      pruneCache();
      tokenCache.set(digest, { verified, expiresAt: now + ttl });
    }

    return verified;
  } catch (error) {
    console.error('Bearer token verification request failed:', error);
    return null;
  }
}

export async function findActiveUserForFlcIdentity(verified: VerifiedFlcToken) {
  let dbUser = verified.userId
    ? await prisma.user.findFirst({
        where: { graphMemberId: verified.userId, archived: false },
        select: { id: true },
      })
    : null;

  if (!dbUser && verified.email) {
    dbUser = await prisma.user.findFirst({
      where: { email: verified.email, archived: false },
      select: { id: true },
    });
  }

  return dbUser;
}

export async function resolveBearerSession(
  authHeader: string | null | undefined,
  loadClaims: (userId: string) => Promise<{
    id: string;
    email: string | null;
    name: string | null;
    image: string | null;
    role: string;
    roles: string[];
    organisationId: string | undefined;
    organisationLevel: string | undefined;
    organisationName: string | undefined;
    activeUserRoleId: string | null;
    activeUserRole: { id: string; role: string; organisationId: string } | null;
  }>,
): Promise<Session | null> {
  const token = extractBearerToken(authHeader);
  if (!token) return null;

  const verified = await verifyFlcBearerToken(token);
  if (!verified) return null;

  const dbUser = await findActiveUserForFlcIdentity(verified);
  if (!dbUser) return null;

  try {
    const claims = await loadClaims(dbUser.id);
    return {
      user: {
        id: claims.id,
        name: claims.name,
        email: claims.email,
        image: claims.image,
        role: claims.role,
        roles: claims.roles,
        organisationId: claims.organisationId ?? null,
        organisationLevel: claims.organisationLevel,
        organisationName: claims.organisationName,
        activeUserRoleId: claims.activeUserRoleId,
        activeUserRole: claims.activeUserRole,
      },
      expires: new Date(verified.expMs).toISOString(),
    };
  } catch {
    return null;
  }
}
