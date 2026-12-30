import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockFindFirst = vi.fn();
const mockUpdate = vi.fn();
const mockCreate = vi.fn();

vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      create: (...args: unknown[]) => mockCreate(...args),
    },
  },
}));

import {
  normalizeGraphMember,
  pickHighestTitle,
  isUserSyncStale,
  autoSyncUserFromGraph,
  normalizePhoneKey,
  getGraphMemberByEmailOrId,
  getGraphMembersByIdsAndEmails,
  syncLocalUserWithGraphMember,
  searchGraphMembers,
  updateGraphMemberPhone,
  upsertUserFromGraphMember,
  FlcGraphError,
  isValidPhoneNumber,
} from './flc-graph';

describe('flc-graph', () => {
  const originalUrl = process.env.MEMBER_GRAPHQL_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.MEMBER_GRAPHQL_URL = 'https://graph.example.test/graphql';
  });

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.MEMBER_GRAPHQL_URL;
    else process.env.MEMBER_GRAPHQL_URL = originalUrl;
    vi.unstubAllGlobals();
  });

  describe('isValidPhoneNumber', () => {
    it('accepts valid local and international numbers', () => {
      expect(isValidPhoneNumber('0241234567')).toBe(true);
      expect(isValidPhoneNumber('+233 24 123 4567')).toBe(true);
      expect(isValidPhoneNumber('024-123-4567')).toBe(true);
    });

    it('rejects empty or invalid numbers', () => {
      expect(isValidPhoneNumber('')).toBe(false);
      expect(isValidPhoneNumber('123')).toBe(false);
      expect(isValidPhoneNumber('abc1234567')).toBe(false);
    });
  });

  describe('normalizeGraphMember', () => {
    it('prefers currentTitle, computes fullName, and falls back to whatsappNumber', () => {
      const m = normalizeGraphMember({
        id: 'm-1',
        firstName: 'Ama',
        middleName: 'K',
        lastName: 'Mensah',
        currentTitle: 'Rev.',
        title: [{ name: 'Pastor' }],
        email: ' Ama@Church.org ',
        phoneNumber: null,
        whatsappNumber: '+233240000111',
        pictureUrl: 'https://cdn.example.com/ama.jpg',
      });
      expect(m).toEqual({
        id: 'm-1',
        firstName: 'Ama',
        middleName: 'K',
        lastName: 'Mensah',
        fullName: 'Ama K Mensah',
        title: 'Rev.',
        email: 'ama@church.org',
        phone: '+233240000111',
        whatsappNumber: '+233240000111',
        image: 'https://cdn.example.com/ama.jpg',
      });
    });

    it('falls back to title[0].name when currentTitle is missing', () => {
      const m = normalizeGraphMember({
        id: 'm-2',
        firstName: 'Kofi',
        lastName: 'Boateng',
        title: [{ name: 'Pastor' }],
        email: 'kofi@church.org',
      });
      expect(m?.title).toBe('Pastor');
      expect(m?.phone).toBeNull();
    });

    it('picks the highest ranked title when currentTitle is null or lower than title[]', () => {
      expect(pickHighestTitle(null, [{ name: 'Pastor' }, { name: 'Bishop' }, { name: 'Reverend' }])).toBe('Bishop');
      expect(pickHighestTitle(null, [{ name: 'Pastor' }, { name: 'Reverend' }])).toBe('Reverend');
      expect(pickHighestTitle('Pastor', [{ name: 'Pastor' }, { name: 'Bishop' }])).toBe('Bishop');
      expect(pickHighestTitle(null, [{ name: 'Elder' }])).toBe('Elder');
    });

    it('returns null when id or email is missing', () => {
      expect(normalizeGraphMember({ id: 'm-3', firstName: 'NoEmail' })).toBeNull();
      expect(normalizeGraphMember({ email: 'noid@church.org' })).toBeNull();
    });
  });

  describe('searchGraphMembers', () => {
    it('returns empty array for queries shorter than 2 chars without calling fetch', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      expect(await searchGraphMembers('a', 'tok')).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('filters email-less members, tokenizes full names across name fields, deduplicates, and ranks prefix matches first', async () => {
      const fetchSpy = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: {
              members: [
                { id: '3', firstName: 'Samuel', middleName: 'Gideon', lastName: 'Darkwa', email: 'sg@flc.org' },
                { id: '1', firstName: 'Gideon', lastName: 'Darkwa', email: 'gd@flc.org' },
                { id: '1', firstName: 'Gideon', lastName: 'Darkwa', email: 'gd@flc.org' },
                { id: '2', firstName: 'Gideon', lastName: 'NoEmail', email: null },
              ],
            },
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const results = await searchGraphMembers('gideon dar', 'jwt-123', 10);
      expect(results).toHaveLength(2);
      expect(results[0].id).toBe('1'); // prefix match ranked first
      expect(results[1].id).toBe('3');

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.query).toContain('$where: MemberWhere');
      expect(body.variables.limit).toBe(10);
      expect(body.variables.where.AND).toHaveLength(3); // email '@' filter + 2 token OR groups
      expect(body.variables.where.AND[0]).toEqual({ email: { contains: '@' } });
      expect(body.variables.where.AND[1].OR).toEqual(
        expect.arrayContaining([
          { firstName: { contains: 'gideon' } },
          { firstName: { contains: 'Gideon' } },
          { firstName: { contains: 'GIDEON' } },
          { middleName: { contains: 'Gideon' } },
          { lastName: { contains: 'Gideon' } },
          { email: { contains: 'gideon' } },
        ]),
      );
      expect(body.variables.where.AND[2].OR).toEqual(
        expect.arrayContaining([
          { firstName: { contains: 'Dar' } },
          { middleName: { contains: 'Dar' } },
          { lastName: { contains: 'Dar' } },
          { email: { contains: 'dar' } },
        ]),
      );
      expect(fetchSpy.mock.calls[0][1].headers.Authorization).toBe('Bearer jwt-123');
    });
  });

  describe('updateGraphMemberPhone', () => {
    const fullMember = {
      id: 'm-9',
      firstName: 'Kwame',
      middleName: 'A',
      lastName: 'Owusu',
      email: 'kwame@flc.org',
      phoneNumber: '0201111111',
      whatsappNumber: '+233201111111',
      pictureUrl: 'https://cdn.example.com/kwame.jpg',
      dob: { date: '1990-05-01' },
      gender: { gender: 'Male' },
      maritalStatus: { status: 'Married' },
      occupation: { occupation: 'Engineer' },
      bacenta: null,
      bacentaSummary: { id: 'bac-42' },
    };

    it('fetches full member, preserves all fields, and writes updated phoneNumber via UpdateMemberDetails', async () => {
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { members: [fullMember] } }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: { UpdateMemberDetails: { id: 'm-9', phoneNumber: '0249999999' } },
            }),
            { status: 200 },
          ),
        );
      vi.stubGlobal('fetch', fetchSpy);

      const res = await updateGraphMemberPhone(
        { graphMemberId: 'm-9', email: 'kwame@flc.org', phone: ' 0249999999 ' },
        'jwt-abc',
      );
      expect(res).toEqual({ graphMemberId: 'm-9', phone: '0249999999' });

      const mutBody = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(mutBody.query).toContain('UpdateMemberDetails');
      expect(mutBody.variables).toEqual({
        id: 'm-9',
        firstName: 'Kwame',
        middleName: 'A',
        lastName: 'Owusu',
        email: 'kwame@flc.org',
        phoneNumber: '0249999999',
        whatsappNumber: '+233201111111',
        dob: '1990-05-01',
        maritalStatus: 'Married',
        gender: 'Male',
        occupation: 'Engineer',
        bacenta: 'bac-42',
        pictureUrl: 'https://cdn.example.com/kwame.jpg',
      });
    });

    it('maps FORBIDDEN GraphQL error to 403 FlcGraphError with isForbidden true', async () => {
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { members: [fullMember] } }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              errors: [{ message: 'Not authorized for this church', extensions: { code: 'FORBIDDEN' } }],
            }),
            { status: 200 },
          ),
        );
      vi.stubGlobal('fetch', fetchSpy);

      await expect(
        updateGraphMemberPhone({ graphMemberId: 'm-9', email: 'kwame@flc.org', phone: '0249999999' }, 'jwt-abc'),
      ).rejects.toMatchObject({
        name: 'FlcGraphError',
        status: 403,
        isForbidden: true,
        message: expect.stringContaining('Synago edit permission'),
      });
    });

    it('returns 404 when member does not exist in Graph', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: { members: [] } }), { status: 200 })),
      );
      await expect(
        updateGraphMemberPhone({ email: 'missing@flc.org', phone: '0249999999' }, 'jwt-abc'),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('returns 400 when required UpdateMemberDetails fields are missing', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                members: [{ id: 'm-10', firstName: 'Incomplete', lastName: 'User', email: 'inc@flc.org' }],
              },
            }),
            { status: 200 },
          ),
        ),
      );
      await expect(
        updateGraphMemberPhone({ graphMemberId: 'm-10', email: 'inc@flc.org', phone: '0249999999' }, 'jwt-abc'),
      ).rejects.toBeInstanceOf(FlcGraphError);
    });
  });

  describe('upsertUserFromGraphMember', () => {
    const member = {
      id: 'm-1',
      firstName: 'Ama',
      middleName: null,
      lastName: 'Mensah',
      fullName: 'Ama Mensah',
      title: 'Pastor',
      email: 'ama@flc.org',
      phone: '0241234567',
      whatsappNumber: null,
      image: 'https://cdn.example.com/ama.jpg',
    };

    it('creates a new user with password null when absent', async () => {
      mockFindFirst.mockResolvedValue(null);
      mockCreate.mockImplementation(async ({ data }) => data);

      const res = await upsertUserFromGraphMember(member);
      expect(res.created).toBe(true);
      expect(mockCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          graphMemberId: 'm-1',
          name: 'Ama Mensah',
          title: 'Pastor',
          email: 'ama@flc.org',
          phone: '0241234567',
          password: null,
        }),
      });
    });

    it('updates existing user without touching roles', async () => {
      mockFindFirst
        .mockResolvedValueOnce({
          id: 'u-1',
          email: 'ama@flc.org',
          phone: '0200000000',
          graphMemberId: 'm-1',
          activeRole: 'CAMPUS_ADMIN',
        })
        .mockResolvedValueOnce(null);
      mockUpdate.mockImplementation(async ({ data }) => ({ id: 'u-1', ...data }));

      const res = await upsertUserFromGraphMember({ ...member, phone: null });
      expect(res.created).toBe(false);
      expect(mockUpdate).toHaveBeenCalledWith({
        where: { id: 'u-1' },
        data: expect.objectContaining({
          graphMemberId: 'm-1',
          name: 'Ama Mensah',
          title: 'Pastor',
          phone: '0200000000',
          email: 'ama@flc.org',
        }),
      });
      const updateArg = mockUpdate.mock.calls[0][0].data;
      expect(updateArg.activeRole).toBeUndefined();
      expect(updateArg.organisationId).toBeUndefined();
      expect(updateArg.archived).toBeUndefined();
    });
  });

  describe('getGraphMemberByEmailOrId', () => {
    it('queries by id first and does not fall back to email when found', async () => {
      const fetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              members: [{ id: 'uuid-1', firstName: 'Ama', lastName: 'M', email: 'new@flc.org' }],
            },
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const m = await getGraphMemberByEmailOrId({ id: 'uuid-1', email: 'old@flc.org' }, 'jwt');
      expect(m?.email).toBe('new@flc.org');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.query).toContain('GetMemberById');
    });

    it('falls back to email when id returns no match', async () => {
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { members: [] } }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                members: [{ id: 'uuid-2', firstName: 'Kofi', lastName: 'B', email: 'kofi@flc.org' }],
              },
            }),
            { status: 200 },
          ),
        );
      vi.stubGlobal('fetch', fetchSpy);

      const m = await getGraphMemberByEmailOrId({ id: 'stale-id', email: 'kofi@flc.org' }, 'jwt');
      expect(m?.id).toBe('uuid-2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('getGraphMembersByIdsAndEmails', () => {
    it('chunks ids/emails/phones and indexes results by id, email, and normalized phone', async () => {
      const ids = Array.from({ length: 55 }, (_, i) => `id-${i}`);
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                members: [
                  { id: 'id-0', firstName: 'Ama', lastName: 'A', email: 'ama@flc.org', phoneNumber: '+233 24 111 2222' },
                ],
              },
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ data: { members: [] } }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                members: [{ id: 'id-e', firstName: 'Kojo', lastName: 'B', email: 'kojo@flc.org' }],
              },
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: {
                members: [{ id: 'id-p', firstName: 'Esi', lastName: 'C', email: 'esi@flc.org', whatsappNumber: '0249998888' }],
              },
            }),
            { status: 200 },
          ),
        );
      vi.stubGlobal('fetch', fetchSpy);

      const res = await getGraphMembersByIdsAndEmails(
        { ids, emails: ['kojo@flc.org'], phones: ['0249998888'] },
        'jwt',
      );
      expect(fetchSpy).toHaveBeenCalledTimes(4); // 2 id chunks + 1 email chunk + 1 phone chunk
      expect(res.byId.get('id-0')?.email).toBe('ama@flc.org');
      expect(res.byEmail.get('kojo@flc.org')?.id).toBe('id-e');
      expect(res.byPhone.get(normalizePhoneKey('0249998888')!)?.[0].id).toBe('id-p');
    });
  });

  describe('syncLocalUserWithGraphMember', () => {
    const graphMember = {
      id: 'uuid-9',
      firstName: 'Ama',
      middleName: null,
      lastName: 'Updated',
      fullName: 'Ama Updated',
      title: 'Rev.',
      email: 'ama.new@flc.org',
      phone: '0245556666',
      whatsappNumber: null,
      image: 'https://cdn.example.com/new.jpg',
    };

    it('propagates email, name, title, image, phone, and graphMemberId changes', async () => {
      mockFindFirst.mockResolvedValue(null); // no duplicate graphMemberId, no duplicate email
      mockUpdate.mockImplementation(async ({ data }) => ({ id: 'u-9', ...data }));

      const res = await syncLocalUserWithGraphMember(
        { id: 'u-9', email: 'ama.old@flc.org', name: 'Ama Old', title: null, image: null, phone: '0200000000', graphMemberId: null },
        graphMember,
      );

      expect(res.emailConflict).toBe(false);
      expect(res.changedFields).toEqual(
        expect.arrayContaining(['graphMemberId', 'name', 'title', 'image', 'phone', 'email']),
      );
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'u-9' },
          data: expect.objectContaining({
            graphMemberId: 'uuid-9',
            email: 'ama.new@flc.org',
            name: 'Ama Updated',
          }),
        }),
      );
    });

    it('keeps existing email and reports emailConflict when new email belongs to another user', async () => {
      mockFindFirst
        .mockResolvedValueOnce(null) // graphMemberId check ok
        .mockResolvedValueOnce({ id: 'u-other' }); // email collision
      mockUpdate.mockImplementation(async ({ data }) => ({ id: 'u-9', ...data }));

      const res = await syncLocalUserWithGraphMember(
        { id: 'u-9', email: 'ama.old@flc.org', name: 'Ama Old', title: null, image: null, phone: '0200000000', graphMemberId: null },
        graphMember,
      );

      expect(res.emailConflict).toBe(true);
      expect(mockUpdate.mock.calls[0][0].data.email).toBe('ama.old@flc.org');
    });

    it('throws 409 FlcGraphError when graphMemberId is already linked to another user', async () => {
      mockFindFirst.mockResolvedValueOnce({ id: 'u-other', email: 'other@flc.org' });

      await expect(
        syncLocalUserWithGraphMember(
          { id: 'u-9', email: 'ama.old@flc.org', phone: null, graphMemberId: null },
          graphMember,
        ),
      ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('autoSyncUserFromGraph', () => {
    it('detects stale users based on graphMemberId and updatedAt TTL', () => {
      expect(isUserSyncStale({ graphMemberId: null, updatedAt: new Date() }, 60_000)).toBe(true);
      expect(isUserSyncStale({ graphMemberId: 'g-1', updatedAt: null }, 60_000)).toBe(true);
      expect(isUserSyncStale({ graphMemberId: 'g-1', updatedAt: new Date() }, 60_000)).toBe(false);
      expect(isUserSyncStale({ graphMemberId: 'g-1', updatedAt: new Date(Date.now() - 120_000) }, 60_000)).toBe(true);
    });

    it('skips Graph fetch when user is fresh', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const res = await autoSyncUserFromGraph(
        { id: 'u-1', email: 'a@flc.org', phone: null, graphMemberId: 'g-1', updatedAt: new Date() },
        'jwt',
      );
      expect(res).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('syncs stale users and swallows Graph failures gracefully', async () => {
      const fetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              members: [
                {
                  id: 'g-1',
                  firstName: 'Peter',
                  lastName: 'Onasis',
                  currentTitle: null,
                  title: [{ name: 'Pastor' }, { name: 'Bishop' }, { name: 'Reverend' }],
                  email: 'peter@flc.org',
                },
              ],
            },
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal('fetch', fetchSpy);
      mockFindFirst.mockResolvedValue(null);
      mockUpdate.mockImplementation(async ({ data }) => ({ id: 'u-1', ...data }));

      const updated = await autoSyncUserFromGraph<{ title: string | null }>(
        { id: 'u-1', email: 'peter@flc.org', phone: null, graphMemberId: 'g-1', updatedAt: new Date(Date.now() - 600_000) },
        'jwt',
      );
      expect(updated?.title).toBe('Bishop');

      vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('network down')));
      const fallback = await autoSyncUserFromGraph(
        { id: 'u-1', email: 'peter@flc.org', phone: null, graphMemberId: 'g-1', updatedAt: new Date(Date.now() - 600_000) },
        'jwt',
      );
      expect(fallback).toBeNull();
    });
  });
});
