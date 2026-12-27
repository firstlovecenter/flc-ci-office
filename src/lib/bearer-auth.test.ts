import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockFindFirst = vi.fn();

vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
    },
  },
}));

import {
  clearBearerTokenCache,
  extractBearerToken,
  verifyFlcBearerToken,
  resolveBearerSession,
} from './bearer-auth';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('bearer-auth', () => {
  const originalUrl = process.env.MEMBER_GRAPHQL_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    clearBearerTokenCache();
    process.env.MEMBER_GRAPHQL_URL = 'https://graph.example.test/graphql';
  });

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.MEMBER_GRAPHQL_URL;
    else process.env.MEMBER_GRAPHQL_URL = originalUrl;
    vi.unstubAllGlobals();
  });

  it('extracts Bearer tokens case-insensitively', () => {
    expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
    expect(extractBearerToken('bearer   tok123  ')).toBe('tok123');
    expect(extractBearerToken('Basic xyz')).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
  });

  it('rejects expired or malformed tokens without calling fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const expired = makeJwt({ userId: 'm-1', email: 'a@flc.org', exp: Math.floor(Date.now() / 1000) - 60 });
    expect(await verifyFlcBearerToken(expired)).toBeNull();
    expect(await verifyFlcBearerToken('not-a-jwt')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('verifies a valid token via GraphQL and caches the result', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { members: [{ id: 'uuid-1', email: 'new@flc.org' }] },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const token = makeJwt({
      userId: 'uuid-1',
      email: 'old@flc.org',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const first = await verifyFlcBearerToken(token);
    const second = await verifyFlcBearerToken(token);

    expect(first?.userId).toBe('uuid-1');
    expect(first?.email).toBe('new@flc.org');
    expect(second).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed on GraphQL errors or HTTP 401', async () => {
    const token = makeJwt({ userId: 'uuid-bad', exp: Math.floor(Date.now() / 1000) + 3600 });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('{}', { status: 401 })));
    expect(await verifyFlcBearerToken(token)).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ errors: [{ message: 'Unauthenticated' }] }), { status: 200 }),
      ),
    );
    expect(await verifyFlcBearerToken(token)).toBeNull();
  });

  it('looks up Postgres user by graphMemberId first and fails closed on roleless/archived users', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: { members: [{ id: 'uuid-1', email: 'u@flc.org' }] } }), { status: 200 }),
      ),
    );

    const token = makeJwt({ userId: 'uuid-1', email: 'u@flc.org', exp: Math.floor(Date.now() / 1000) + 3600 });

    mockFindFirst.mockResolvedValueOnce({ id: 'pg-1' });
    const loadClaims = vi.fn().mockResolvedValueOnce({
      id: 'pg-1',
      email: 'u@flc.org',
      name: 'Ama',
      image: null,
      role: 'CAMPUS_ADMIN',
      roles: ['CAMPUS_ADMIN'],
      organisationId: 'org-1',
      organisationLevel: 'CAMPUS',
      organisationName: 'Legon Campus',
      activeUserRoleId: 'ur-1',
      activeUserRole: { id: 'ur-1', role: 'CAMPUS_ADMIN', organisationId: 'org-1' },
    });

    const session = await resolveBearerSession(`Bearer ${token}`, loadClaims);
    expect(session?.user.id).toBe('pg-1');
    expect(session?.user.role).toBe('CAMPUS_ADMIN');
    expect(mockFindFirst).toHaveBeenCalledWith({
      where: { graphMemberId: 'uuid-1', archived: false },
      select: { id: true },
    });

    mockFindFirst.mockResolvedValueOnce({ id: 'pg-2' });
    const loadClaimsThrow = vi.fn().mockRejectedValueOnce(new Error('User account is no longer active'));
    expect(await resolveBearerSession(`Bearer ${token}`, loadClaimsThrow)).toBeNull();
  });
});
