import { NextAuthOptions, getServerSession, type Session } from 'next-auth';
import { getToken } from 'next-auth/jwt';
import { headers } from 'next/headers';
import type { NextRequest } from 'next/server';
import CredentialsProvider from 'next-auth/providers/credentials';
import { prisma, getWorkerCtx } from '@/lib/prisma';
import { extractBearerToken, resolveBearerSession } from '@/lib/bearer-auth';
import {
  getGraphMemberByEmailOrId,
  isFlcGraphConfigured,
  syncLocalUserWithGraphMember,
} from '@/lib/flc-graph';
import type { Role } from '@prisma/client';

/** Decode a JWT payload without failing on URL-safe base64. */
function decodeJwtPayload(accessToken: string | null): Record<string, unknown> | null {
  if (!accessToken) return null;
  try {
    const part = accessToken.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Server-only helper to retrieve the caller's FLC Auth JWT from Bearer header or NextAuth cookie. */
export async function getFlcAccessToken(req: NextRequest | Request): Promise<string | null> {
  const bearer = extractBearerToken(req.headers.get('authorization'));
  if (bearer) return bearer;

  try {
    const token = await getToken({
      req: req as NextRequest,
      secret: process.env.NEXTAUTH_SECRET,
    });
    return typeof token?.flcAccessToken === 'string' && token.flcAccessToken.trim()
      ? token.flcAccessToken
      : null;
  } catch {
    return null;
  }
}

/**
 * Unified session resolver for API routes: accepts either a native FL One
 * `Authorization: Bearer <FLC JWT>` header or the web NextAuth cookie session.
 * If a Bearer header is present, it is evaluated fail-closed without falling
 * back to cookies.
 */
export async function getApiSession(req?: Request | NextRequest): Promise<Session | null> {
  let authHeader: string | null = null;
  if (req) {
    authHeader = req.headers.get('authorization');
  } else {
    try {
      const h = await headers();
      authHeader = h.get('authorization');
    } catch {
      authHeader = null;
    }
  }

  if (authHeader && /^bearer\s+/i.test(authHeader.trim())) {
    return resolveBearerSession(authHeader, loadAuthClaimsForRequest);
  }

  return getServerSession(authOptions);
}

interface VerifiedAuthResult {
  email: string;
  accessToken: string | null;
  authUserId: string | null;
}

/**
 * Credential verification is delegated to the custom auth lambda.
 * NextAuth here is only a session shell: the lambda confirms the password,
 * and this app derives roles/organisations from its own Prisma DB by email.
 * Account lockout / rate-limiting is owned by the lambda.
 */
async function verifyWithAuthLambda(email: string, password: string): Promise<VerifiedAuthResult | null> {
  // Read at runtime so Cloudflare Workers secrets are always picked up.
  // Strip trailing slashes and any accidental trailing /login (matches flc-hineni).
  const authApiUrl = process.env.AUTH_API_URL?.trim().replace(/\/+$/, '').replace(/\/login$/i, '');
  const authApiKey = process.env.AUTH_API_KEY;

  if (!authApiUrl) {
    console.error('AUTH_API_URL is not configured');
    return null;
  }

  try {
    const res = await fetch(`${authApiUrl}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authApiKey ? { 'x-api-key': authApiKey } : {}),
      },
      body: JSON.stringify({ email, password }),
    });

    if (!res.ok) {
      // 401 invalid credentials, 400 validation, etc. — treat all as failure.
      console.warn('Auth service login failed:', res.status);
      return null;
    }

    const data = await res.json();
    const accessToken =
      typeof data?.tokens?.accessToken === 'string' && data.tokens.accessToken.trim()
        ? data.tokens.accessToken.trim()
        : typeof data?.accessToken === 'string' && data.accessToken.trim()
          ? data.accessToken.trim()
          : null;

    const payload = decodeJwtPayload(accessToken);
    const rawEmail =
      (typeof data?.user?.email === 'string' && data.user.email.trim()) ||
      (typeof payload?.email === 'string' && payload.email.trim()) ||
      '';
    if (!rawEmail) {
      return null;
    }

    const rawUserId =
      (typeof payload?.userId === 'string' && payload.userId.trim()) ||
      (typeof data?.user?.id === 'string' && data.user.id.trim()) ||
      (typeof payload?.sub === 'string' && payload.sub.trim()) ||
      '';

    return {
      email: rawEmail.toLowerCase(),
      accessToken,
      authUserId: rawUserId || null,
    };
  } catch (error) {
    console.error('Auth lambda request failed:', error);
    return null;
  }
}

type AuthClaims = {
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
};

/**
 * Load authoritative role/org claims from the DB.
 * JWT is a session carrier only — claims are revalidated from here.
 * Throws on missing/archived users so callers can fail closed.
 */
async function loadAuthClaimsFromDb(userId: string): Promise<AuthClaims> {
  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      organisation: true,
      activeUserRole: { include: { organisation: true } },
      userRoles: { include: { organisation: true } },
    },
  });

  if (!dbUser || dbUser.archived) {
    throw new Error('User account is no longer active');
  }

  const allRoles = dbUser.userRoles
    .map((ur) => ur.role)
    .filter((r): r is Role => r !== null);
  const isSuperUser =
    dbUser.activeRole === 'SUPERADMIN' || dbUser.activeRole === 'DENOMINATION_ADMIN';

  if (isSuperUser) {
    return {
      id: dbUser.id,
      email: dbUser.email,
      name: dbUser.name,
      image: dbUser.image,
      role: dbUser.activeRole as string,
      roles: allRoles.length > 0 ? (allRoles as string[]) : [dbUser.activeRole as string],
      organisationId: dbUser.organisationId || undefined,
      organisationLevel: dbUser.organisation?.level || undefined,
      organisationName: dbUser.organisation?.name || undefined,
      activeUserRoleId: dbUser.activeUserRoleId || null,
      activeUserRole: dbUser.activeUserRole
        ? {
            id: dbUser.activeUserRole.id,
            role: dbUser.activeUserRole.role as string,
            organisationId: dbUser.activeUserRole.organisationId,
          }
        : null,
    };
  }

  if (dbUser.userRoles.length === 0) {
    throw new Error('User account is no longer active');
  }

  const activeRole = dbUser.activeUserRole || dbUser.userRoles[0];
  if (!activeRole?.role) {
    throw new Error('User account is no longer active');
  }

  return {
    id: dbUser.id,
    email: dbUser.email,
    name: dbUser.name,
    image: dbUser.image,
    role: activeRole.role as string,
    roles: allRoles as string[],
    organisationId: activeRole.organisationId,
    organisationLevel: activeRole.organisation?.level || undefined,
    organisationName: activeRole.organisation?.name || undefined,
    activeUserRoleId: activeRole.id,
    activeUserRole: {
      id: activeRole.id,
      role: activeRole.role as string,
      organisationId: activeRole.organisationId,
    },
  };
}

/**
 * Per-request memo for the routine revalidation reads.
 *
 * One getServerSession() runs the jwt callback and then the session callback,
 * and both reload the same claims — two identical DB round trips per API call.
 * Sharing the in-flight promise for the life of one Workers request halves
 * that without weakening fail-closed revalidation: every new request still
 * reads the DB. Off Workers (Node, tests) there is no request key, so every
 * call reads the DB exactly as before.
 *
 * Only the periodic jwt revalidation and the session callback use this; the
 * update/impersonation paths always read fresh.
 */
const claimsByRequest = new WeakMap<object, Map<string, Promise<AuthClaims>>>();

export function loadAuthClaimsForRequest(userId: string): Promise<AuthClaims> {
  const requestKey = getWorkerCtx();
  if (!requestKey) return loadAuthClaimsFromDb(userId);

  let byUser = claimsByRequest.get(requestKey);
  if (!byUser) {
    byUser = new Map();
    claimsByRequest.set(requestKey, byUser);
  }
  let pending = byUser.get(userId);
  if (!pending) {
    pending = loadAuthClaimsFromDb(userId);
    // Never cache a failure: a retry within the request must hit the DB again.
    pending.catch(() => byUser!.delete(userId));
    byUser.set(userId, pending);
  }
  return pending;
}

function applyClaimsToToken(token: Record<string, unknown>, claims: AuthClaims) {
  token.id = claims.id;
  token.email = claims.email;
  token.name = claims.name;
  token.picture = claims.image;
  token.role = claims.role;
  token.roles = claims.roles;
  token.organisationId = claims.organisationId;
  token.organisationLevel = claims.organisationLevel;
  token.organisationName = claims.organisationName;
  token.activeUserRoleId = claims.activeUserRoleId;
  token.activeUserRole = claims.activeUserRole;
}

export const authOptions: NextAuthOptions = {
    secret: process.env.NEXTAUTH_SECRET,
    session: {
        strategy: 'jwt',
        maxAge: 4 * 60 * 60, // 4 hours for all users
    },
    pages: {
        signIn: '/auth/login',
        signOut: '/auth/login',
    },
    providers: [
        CredentialsProvider({
            name: 'Credentials',
            credentials: {
                email: { label: 'Email', type: 'text' },
                password: { label: 'Password', type: 'password' },
            },
            async authorize(credentials) {
                if (!credentials?.email || !credentials?.password) {
                    return null;
                }

                // Step 1: verify credentials against the auth lambda (source of truth
                // for passwords). The lambda only accepts email — no phone login.
                const verified = await verifyWithAuthLambda(
                    credentials.email.trim(),
                    credentials.password,
                );

                if (!verified) {
                    return null;
                }

                // Step 2: derive this app's roles/organisation from its own Prisma DB.
                // Match by Graph UUID (graphMemberId) FIRST so users who changed their
                // email on Synago can still sign in, then fall back to verified email.
                const userInclude = {
                    organisation: true,
                    activeUserRole: {
                        include: { organisation: true },
                    },
                    userRoles: {
                        include: { organisation: true },
                    },
                };

                let user = verified.authUserId
                    ? await prisma.user.findFirst({
                        where: {
                            graphMemberId: verified.authUserId,
                            archived: false,
                        },
                        include: userInclude,
                    })
                    : null;

                if (!user) {
                    user = await prisma.user.findFirst({
                        where: {
                            email: verified.email,
                            archived: false,
                        },
                        include: userInclude,
                    });
                }

                if (!user) {
                    console.warn(`Auth lambda authenticated ${verified.email} but no matching active user exists in this app`);
                    return null;
                }

                // Best-effort profile sync from FLC Member Graph on login.
                // Never block login if the Graph is temporarily unavailable.
                if (verified.accessToken && isFlcGraphConfigured()) {
                    try {
                        const graphMember = await getGraphMemberByEmailOrId(
                            {
                                id: user.graphMemberId || verified.authUserId || undefined,
                                email: verified.email,
                            },
                            verified.accessToken,
                        );
                        if (graphMember) {
                            const { user: synced } = await syncLocalUserWithGraphMember(user, graphMember);
                            user = {
                                ...user,
                                graphMemberId: synced.graphMemberId,
                                name: synced.name,
                                title: synced.title,
                                email: synced.email,
                                image: synced.image,
                                phone: synced.phone,
                            };
                        }
                    } catch (syncError) {
                        console.warn('Best-effort FLC Graph profile sync failed during login:', syncError);
                    }
                }

                // SUPERADMIN users may not have UserRole entries (legacy setup)
                // Check if user has a direct activeRole set
                if (user.activeRole === 'SUPERADMIN' || user.activeRole === 'DENOMINATION_ADMIN') {
                    const allRoles = user.userRoles.length > 0 
                        ? user.userRoles.map(ur => ur.role).filter((r): r is Role => r !== null)
                        : (user.activeRole ? [user.activeRole] : []);
                    
                    return {
                        id: user.id,
                        email: user.email,
                        name: user.name,
                        image: user.image,
                        role: user.activeRole,
                        roles: allRoles as string[],
                        organisationId: user.organisationId || undefined,
                        organisationLevel: user.organisation?.level || undefined,
                        organisationName: user.organisation?.name,
                        activeUserRoleId: user.activeUserRoleId || undefined,
                        activeUserRole: user.activeUserRole ? {
                            id: user.activeUserRole.id,
                            role: user.activeUserRole.role as string,
                            organisationId: user.activeUserRole.organisationId,
                        } : undefined,
                        flcAccessToken: verified.accessToken ?? undefined,
                        flcAuthUserId: verified.authUserId ?? undefined,
                    } as any;
                }

                // For other users, they need at least one UserRole entry
                if (user.userRoles.length === 0) {
                    return null;
                }

                // Use activeUserRole if set, otherwise use first userRole
                const activeRole = user.activeUserRole || user.userRoles[0];
                const allRoles: Role[] = user.userRoles.map(ur => ur.role).filter((r): r is Role => r !== null);

                if (!activeRole) {
                    return null;
                }

                return {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    image: user.image,
                    role: activeRole.role,
                    roles: allRoles as string[],
                    organisationId: activeRole.organisationId,
                    organisationLevel: activeRole.organisation?.level,
                    organisationName: activeRole.organisation?.name,
                    activeUserRoleId: activeRole.id,
                    activeUserRole: {
                        id: activeRole.id,
                        role: activeRole.role as string,
                        organisationId: activeRole.organisationId,
                    },
                    flcAccessToken: verified.accessToken ?? undefined,
                    flcAuthUserId: verified.authUserId ?? undefined,
                } as any;
            },
        }),
    ],
    callbacks: {
        async session({ session, token }) {
            if ((token as any).expired || !token.id || !token.email) {
                throw new Error('Session expired or invalid');
            }

            // Fail closed: every session read reloads role/org from DB.
            // JWT is only a carrier for id + expiry + impersonation flags.
            try {
                const claims = await loadAuthClaimsForRequest(token.id as string);
                session.user.id = claims.id;
                session.user.name = claims.name as string;
                session.user.email = claims.email as string;
                session.user.image = claims.image as string;
                session.user.role = claims.role;
                session.user.roles = claims.roles;
                session.user.organisationId = claims.organisationId as string;
                session.user.organisationLevel = claims.organisationLevel as string;
                session.user.organisationName = claims.organisationName as string;
                session.user.activeUserRoleId = claims.activeUserRoleId;
                session.user.activeUserRole = claims.activeUserRole as any;
                session.user.loginAt = token.loginAt as number;
                session.user.isImpersonating = token.isImpersonating as boolean | undefined;
                session.user.originalAdminId = token.originalAdminId as string | undefined;
                session.user.originalAdminName = token.originalAdminName as string | undefined;
            } catch (error) {
                if (error instanceof Error && (
                    error.message === 'User account is no longer active' ||
                    error.message === 'Session expired or invalid'
                )) {
                    throw error;
                }
                console.error('Session revalidation failed (fail-closed):', error);
                throw new Error('Session expired or invalid');
            }

            return session;
        },
        async jwt({ token, user, trigger, session }) {
            // If the token was previously invalidated (no id) and this isn't
            // a fresh sign-in, keep it invalidated so the phantom can't recover.
            if (!token.id && !user) {
                return { expired: true } as any;
            }

            if (user) {
                token.id = user.id;
                token.name = user.name;
                token.email = user.email;
                token.picture = user.image;
                token.role = user.role;
                token.roles = user.roles;
                token.organisationId = user.organisationId;
                token.organisationLevel = user.organisationLevel;
                token.organisationName = user.organisationName;
                token.activeUserRoleId = user.activeUserRoleId;
                token.activeUserRole = user.activeUserRole;
                token.flcAccessToken = user.flcAccessToken;
                token.flcAuthUserId = user.flcAuthUserId;
                token.loginAt = Date.now();
            }

            // Check session expiry — 4 hours for all users
            if (token.loginAt) {
                const elapsed = Date.now() - (token.loginAt as number);
                const maxDuration = 4 * 60 * 60 * 1000; // 4 hours
                if (elapsed > maxDuration) {
                    // Return a clearly-marked expired token so subsequent
                    // requests don't accidentally treat it as valid.
                    return { expired: true } as any;
                }
            }
            
            // Handle session update (e.g., when switching roles)
            // This runs when update() is called from the client
            if (trigger === 'update') {
                // Handle stop impersonation
                if ((session as any)?.stopImpersonation === true && token.isImpersonating && token.originalAdminId) {
                    try {
                        const claims = await loadAuthClaimsFromDb(token.originalAdminId as string);
                        applyClaimsToToken(token as any, claims);
                        token.isImpersonating = undefined;
                        token.originalAdminId = undefined;
                        token.originalAdminEmail = undefined;
                        token.originalAdminName = undefined;
                    } catch {
                        return { expired: true } as any;
                    }
                    return token;
                }

                // Handle start impersonation — only SUPERADMIN may do this
                if ((session as any)?.impersonateUserId && token.role === 'SUPERADMIN') {
                    try {
                        const claims = await loadAuthClaimsFromDb((session as any).impersonateUserId as string);
                        const origAdminId = token.id as string;
                        const origAdminEmail = token.email as string;
                        const origAdminName = token.name as string;
                        applyClaimsToToken(token as any, claims);
                        token.isImpersonating = true;
                        token.originalAdminId = origAdminId;
                        token.originalAdminEmail = origAdminEmail;
                        token.originalAdminName = origAdminName;
                    } catch {
                        // Keep admin token if target cannot be loaded
                    }
                    return token;
                }

                // Role switch / profile refresh — reload claims from DB
                try {
                    const claims = await loadAuthClaimsFromDb(token.id as string);
                    applyClaimsToToken(token as any, claims);
                } catch {
                    return { expired: true } as any;
                }
                return token;
            }

            // Periodic revalidation: refresh claims from DB on every JWT pass
            // so revoked roles / org moves take effect without waiting for update().
            if (token.id && !user) {
                try {
                    const claims = await loadAuthClaimsForRequest(token.id as string);
                    applyClaimsToToken(token as any, claims);
                } catch {
                    return { expired: true } as any;
                }
            }
            
            return token;
        },
    },
    events: {
        async signIn({ user }) {
            try {
                await prisma.auditLog.create({
                    data: {
                        userId: user.id,
                        actionType: 'LOGIN',
                        entityType: 'User',
                        entityId: user.id,
                        description: 'User logged in',
                        severity: 'LOW',
                        success: true,
                    },
                });
            } catch (error) {
                console.error('Failed to log login event:', error);
            }
        },
        async signOut({ token }) {
            try {
                // Log the logout event for audit trail
                if (token?.id) {
                    await prisma.auditLog.create({
                        data: {
                            userId: token.id as string,
                            actionType: 'LOGOUT',
                            entityType: 'User',
                            entityId: token.id as string,
                            description: 'User logged out',
                            severity: 'LOW',
                            success: true,
                        },
                    });
                }
            } catch (error) {
                console.error('Failed to log logout event:', error);
            }
        },
    },
};
