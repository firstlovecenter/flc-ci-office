import crypto from 'crypto';
import { prisma } from '@/lib/prisma';

export interface FlcGraphMember {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  fullName: string;
  title: string | null;
  email: string;
  phone: string | null;
  whatsappNumber: string | null;
  image: string | null;
}

interface RawGraphMember {
  id?: string | null;
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  currentTitle?: string | null;
  title?: Array<{ name?: string | null } | null> | null;
  email?: string | null;
  phoneNumber?: string | null;
  whatsappNumber?: string | null;
  pictureUrl?: string | null;
  dob?: { date?: string | null } | null;
  gender?: { gender?: string | null } | null;
  maritalStatus?: { status?: string | null } | null;
  occupation?: { occupation?: string | null } | null;
  bacenta?: { id?: string | null } | null;
  bacentaSummary?: { id?: string | null } | null;
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{
    message?: string;
    extensions?: {
      code?: string;
      [key: string]: unknown;
    };
  }>;
}

export class FlcGraphError extends Error {
  status: number;
  code?: string;
  isForbidden: boolean;

  constructor(
    message: string,
    options: { status?: number; code?: string; isForbidden?: boolean } = {},
  ) {
    super(message);
    this.name = 'FlcGraphError';
    this.status = options.status ?? 502;
    this.code = options.code;
    this.isForbidden = Boolean(options.isForbidden);
  }
}

export const PHONE_NUMBER_PATTERN = /^[+]?[\d\s-]{7,20}$/;

export function isValidPhoneNumber(phone: string): boolean {
  return PHONE_NUMBER_PATTERN.test(phone.trim());
}

/** Normalize phone numbers to last 9 digits (or full digits) for fuzzy matching across formats like +23324... vs 024... */
export function normalizePhoneKey(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D+/g, '');
  if (digits.length < 7) return null;
  return digits.length > 9 ? digits.slice(-9) : digits;
}

/** Read at runtime so Cloudflare Workers secrets/vars are always picked up. */
export function getMemberGraphqlUrl(): string | null {
  const url = process.env.MEMBER_GRAPHQL_URL?.trim();
  return url ? url : null;
}

export function isFlcGraphConfigured(): boolean {
  return getMemberGraphqlUrl() !== null;
}

const TITLE_RANK: Record<string, number> = {
  pastor: 0,
  ps: 0,
  lp: 0,
  reverend: 1,
  rev: 1,
  lr: 1,
  apostle: 2,
  bishop: 3,
  mother: 3,
  archbishop: 4,
};

function titleRank(title: string): number {
  const key = title.trim().toLowerCase().replace(/\.+$/, '');
  return Object.prototype.hasOwnProperty.call(TITLE_RANK, key) ? TITLE_RANK[key] : -1;
}

/**
 * Picks the highest-ranked ecclesiastical title across `currentTitle` and the
 * `title` array returned by the GraphQL API. Needed because upstream Neo4j
 * returns `currentTitle: null` when `r.inactive` is null and `title` arrives
 * in arbitrary order (often with "Pastor" first).
 */
export function pickHighestTitle(
  currentTitle: string | null | undefined,
  titles?: Array<{ name?: string | null } | null> | null,
): string | null {
  const candidates: string[] = [];
  if (typeof currentTitle === 'string' && currentTitle.trim()) {
    candidates.push(currentTitle.trim());
  }
  if (Array.isArray(titles)) {
    for (const entry of titles) {
      if (typeof entry?.name === 'string' && entry.name.trim()) {
        candidates.push(entry.name.trim());
      }
    }
  }
  if (candidates.length === 0) return null;

  let best = candidates[0];
  let bestRank = titleRank(best);
  for (let i = 1; i < candidates.length; i++) {
    const rank = titleRank(candidates[i]);
    if (rank > bestRank) {
      best = candidates[i];
      bestRank = rank;
    }
  }
  return best;
}

export function normalizeGraphMember(raw: RawGraphMember | null | undefined): FlcGraphMember | null {
  if (!raw) return null;

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const email = typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : '';
  if (!id || !email) return null;

  const firstName = typeof raw.firstName === 'string' ? raw.firstName.trim() : '';
  const middleName = typeof raw.middleName === 'string' && raw.middleName.trim()
    ? raw.middleName.trim()
    : null;
  const lastName = typeof raw.lastName === 'string' ? raw.lastName.trim() : '';
  const fullName =
    (typeof raw.fullName === 'string' && raw.fullName.trim()) ||
    [firstName, middleName, lastName].filter(Boolean).join(' ').trim() ||
    email;

  const title = pickHighestTitle(raw.currentTitle, raw.title);

  const phoneNumber = typeof raw.phoneNumber === 'string' && raw.phoneNumber.trim()
    ? raw.phoneNumber.trim()
    : null;
  const whatsappNumber = typeof raw.whatsappNumber === 'string' && raw.whatsappNumber.trim()
    ? raw.whatsappNumber.trim()
    : null;
  const image = typeof raw.pictureUrl === 'string' && raw.pictureUrl.trim()
    ? raw.pictureUrl.trim()
    : null;

  return {
    id,
    firstName,
    middleName,
    lastName,
    fullName,
    title,
    email,
    phone: phoneNumber || whatsappNumber || null,
    whatsappNumber,
    image,
  };
}

const FORBIDDEN_MESSAGE_RE = /forbidden|not authorized|unauthenticated|not authenticated/i;

async function graphRequest<T>(
  query: string,
  variables: Record<string, unknown>,
  accessToken: string,
): Promise<T> {
  const endpoint = getMemberGraphqlUrl();
  if (!endpoint) {
    throw new FlcGraphError('FLC Member Directory is not configured.', { status: 503 });
  }
  if (!accessToken?.trim()) {
    throw new FlcGraphError('Please sign in again to connect to the FLC Directory.', {
      status: 401,
      isForbidden: true,
    });
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Network error';
    throw new FlcGraphError(`Could not reach the FLC Directory: ${message}`, { status: 502 });
  }

  if (response.status === 401 || response.status === 403) {
    throw new FlcGraphError('You do not have permission to access this FLC Directory resource.', {
      status: 403,
      code: 'FORBIDDEN',
      isForbidden: true,
    });
  }

  let payload: GraphQLResponse<T>;
  try {
    payload = (await response.json()) as GraphQLResponse<T>;
  } catch {
    throw new FlcGraphError(
      `Invalid response from the FLC Directory (HTTP ${response.status}).`,
      { status: 502 },
    );
  }

  if (payload.errors && payload.errors.length > 0) {
    const first = payload.errors[0];
    const message = first?.message?.trim() || 'FLC Directory request failed.';
    const code = typeof first?.extensions?.code === 'string' ? first.extensions.code : undefined;

    if (code === 'FORBIDDEN' || code === 'UNAUTHENTICATED' || FORBIDDEN_MESSAGE_RE.test(message)) {
      throw new FlcGraphError(message, { status: 403, code: code ?? 'FORBIDDEN', isForbidden: true });
    }
    if (code === 'BAD_USER_INPUT' || code === 'GRAPHQL_VALIDATION_FAILED') {
      throw new FlcGraphError(message, { status: 400, code });
    }
    throw new FlcGraphError(message, { status: 502, code });
  }

  if (!response.ok || !payload.data) {
    throw new FlcGraphError(
      `FLC Directory request failed (HTTP ${response.status}).`,
      { status: 502 },
    );
  }

  return payload.data;
}

const MEMBER_IDENTITY_SELECTION = `
  id
  firstName
  middleName
  lastName
  fullName
  currentTitle
  title { name }
  email
  phoneNumber
  whatsappNumber
  pictureUrl
`;

const MEMBER_DETAILS_FOR_UPDATE_SELECTION = `
  id
  firstName
  middleName
  lastName
  email
  phoneNumber
  whatsappNumber
  pictureUrl
  dob { date }
  gender { gender }
  maritalStatus { status }
  occupation { occupation }
  bacenta { id }
  bacentaSummary { id }
`;

export async function getGraphMemberByEmailOrId(
  params: { id?: string | null; email?: string | null },
  accessToken: string,
): Promise<FlcGraphMember | null> {
  const id = params.id?.trim() || undefined;
  const email = params.email?.trim().toLowerCase() || undefined;
  if (!id && !email) return null;

  // UUID-first lookup: when graphMemberId is known, match by id first so
  // Synago email changes never break the link or match a recycled email.
  if (id) {
    const byIdQuery = `
      query GetMemberById($id: ID!) {
        members(where: { id: { eq: $id } }, limit: 1) {
          ${MEMBER_IDENTITY_SELECTION}
        }
      }
    `;
    const data = await graphRequest<{ members?: RawGraphMember[] }>(
      byIdQuery,
      { id },
      accessToken,
    );
    const raw = Array.isArray(data.members) ? data.members[0] : null;
    const normalized = normalizeGraphMember(raw);
    if (normalized) return normalized;
    if (!email) return null;
  }

  const byEmailQuery = `
    query GetMemberByEmail($email: String!) {
      members(where: { email: { eq: $email } }, limit: 1) {
        ${MEMBER_IDENTITY_SELECTION}
      }
    }
  `;
  const data = await graphRequest<{ members?: RawGraphMember[] }>(
    byEmailQuery,
    { email },
    accessToken,
  );
  const raw = Array.isArray(data.members) ? data.members[0] : null;
  return normalizeGraphMember(raw);
}

const BATCH_CHUNK_SIZE = 50;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export interface BatchGraphMembersResult {
  byId: Map<string, FlcGraphMember>;
  byEmail: Map<string, FlcGraphMember>;
  byPhone: Map<string, FlcGraphMember[]>;
}

/**
 * Batch-fetches members from the FLC Member Graph in chunks of 50 by id, email,
 * and (optionally) phoneNumber / whatsappNumber for mapping & bulk syncing.
 */
export async function getGraphMembersByIdsAndEmails(
  params: { ids?: string[]; emails?: string[]; phones?: string[] },
  accessToken: string,
): Promise<BatchGraphMembersResult> {
  const byId = new Map<string, FlcGraphMember>();
  const byEmail = new Map<string, FlcGraphMember>();
  const byPhone = new Map<string, FlcGraphMember[]>();

  const recordMember = (raw: RawGraphMember | null | undefined) => {
    const member = normalizeGraphMember(raw);
    if (!member) return;
    byId.set(member.id, member);
    byEmail.set(member.email, member);

    const seenKeys = new Set<string>();
    for (const candidate of [member.phone, member.whatsappNumber, raw?.phoneNumber]) {
      const key = normalizePhoneKey(candidate);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const bucket = byPhone.get(key) ?? [];
      if (!bucket.some((m) => m.id === member.id)) {
        bucket.push(member);
        byPhone.set(key, bucket);
      }
    }
  };

  const uniqueIds = Array.from(
    new Set((params.ids ?? []).map((v) => v?.trim()).filter((v): v is string => Boolean(v))),
  );
  const uniqueEmails = Array.from(
    new Set((params.emails ?? []).map((v) => v?.trim().toLowerCase()).filter((v): v is string => Boolean(v))),
  );
  const uniquePhones = Array.from(
    new Set((params.phones ?? []).map((v) => v?.trim()).filter((v): v is string => Boolean(v))),
  );

  for (const chunk of chunkArray(uniqueIds, BATCH_CHUNK_SIZE)) {
    const query = `
      query BatchMembersById($ids: [ID!]!) {
        members(where: { id: { in: $ids } }, limit: ${BATCH_CHUNK_SIZE}) {
          ${MEMBER_IDENTITY_SELECTION}
        }
      }
    `;
    const data = await graphRequest<{ members?: RawGraphMember[] }>(query, { ids: chunk }, accessToken);
    for (const raw of data.members ?? []) recordMember(raw);
  }

  for (const chunk of chunkArray(uniqueEmails, BATCH_CHUNK_SIZE)) {
    const query = `
      query BatchMembersByEmail($emails: [String!]!) {
        members(where: { email: { in: $emails } }, limit: ${BATCH_CHUNK_SIZE}) {
          ${MEMBER_IDENTITY_SELECTION}
        }
      }
    `;
    const data = await graphRequest<{ members?: RawGraphMember[] }>(query, { emails: chunk }, accessToken);
    for (const raw of data.members ?? []) recordMember(raw);
  }

  for (const chunk of chunkArray(uniquePhones, BATCH_CHUNK_SIZE)) {
    const query = `
      query BatchMembersByPhone($phones: [String!]!) {
        members(
          where: {
            OR: [
              { phoneNumber: { in: $phones } }
              { whatsappNumber: { in: $phones } }
            ]
          }
          limit: ${BATCH_CHUNK_SIZE * 2}
        ) {
          ${MEMBER_IDENTITY_SELECTION}
        }
      }
    `;
    const data = await graphRequest<{ members?: RawGraphMember[] }>(query, { phones: chunk }, accessToken);
    for (const raw of data.members ?? []) recordMember(raw);
  }

  return { byId, byEmail, byPhone };
}

function tokenCaseVariants(token: string): string[] {
  const raw = token.trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const title = raw[0].toUpperCase() + raw.slice(1).toLowerCase();
  const upper = raw.toUpperCase();
  return Array.from(new Set([raw, lower, title, upper]));
}

export async function searchGraphMembers(
  query: string,
  accessToken: string,
  limit = 15,
): Promise<FlcGraphMember[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  const tokens = q.split(/\s+/).filter(Boolean).slice(0, 4);
  if (tokens.length === 0) return [];

  const clampedLimit = Math.max(1, Math.min(limit, 50));

  // Filter for members with an email in Neo4j so common first names don't fill
  // the limit with email-less records, and require every query token to match
  // across firstName, middleName, lastName, email (or phone for 4+ digits).
  const andClauses: Array<Record<string, unknown>> = [
    { email: { contains: '@' } },
    ...tokens.map((token) => {
      const variants = tokenCaseVariants(token);
      const lower = token.toLowerCase();
      const orClauses: Array<Record<string, unknown>> = [
        ...variants.map((v) => ({ firstName: { contains: v } })),
        ...variants.map((v) => ({ middleName: { contains: v } })),
        ...variants.map((v) => ({ lastName: { contains: v } })),
        { email: { contains: lower } },
      ];
      if (/\d{4,}/.test(token)) {
        orClauses.push(
          { phoneNumber: { contains: token } },
          { whatsappNumber: { contains: token } },
        );
      }
      return { OR: orClauses };
    }),
  ];

  const where = { AND: andClauses };

  const gql = `
    query SearchMembers($where: MemberWhere, $limit: Int!) {
      members(where: $where, limit: $limit) {
        ${MEMBER_IDENTITY_SELECTION}
      }
    }
  `;

  const data = await graphRequest<{ members?: RawGraphMember[] }>(
    gql,
    { where, limit: clampedLimit },
    accessToken,
  );

  const seen = new Set<string>();
  const results: FlcGraphMember[] = [];
  for (const raw of data.members ?? []) {
    const member = normalizeGraphMember(raw);
    if (!member || seen.has(member.id)) continue;
    seen.add(member.id);
    results.push(member);
  }

  // Rank exact/prefix full-name matches ahead of partial substring matches.
  const qLower = q.toLowerCase();
  results.sort((a, b) => {
    const score = (m: FlcGraphMember) => {
      const full = m.fullName.toLowerCase();
      if (full === qLower) return 0;
      if (full.startsWith(qLower)) return 1;
      if (full.includes(qLower)) return 2;
      if (m.email.toLowerCase().startsWith(qLower)) return 3;
      return 4;
    };
    const diff = score(a) - score(b);
    return diff !== 0 ? diff : a.fullName.localeCompare(b.fullName);
  });

  return results.slice(0, clampedLimit);
}

const UPDATE_MEMBER_DETAILS_MUTATION = `
  mutation UpdateMemberDetails(
    $id: ID!
    $firstName: String!
    $middleName: String
    $lastName: String!
    $email: String
    $phoneNumber: String!
    $whatsappNumber: String
    $dob: String
    $maritalStatus: String!
    $gender: String!
    $occupation: String
    $bacenta: String!
    $pictureUrl: String!
  ) {
    UpdateMemberDetails(
      id: $id
      firstName: $firstName
      middleName: $middleName
      lastName: $lastName
      email: $email
      phoneNumber: $phoneNumber
      whatsappNumber: $whatsappNumber
      dob: $dob
      maritalStatus: $maritalStatus
      gender: $gender
      occupation: $occupation
      bacenta: $bacenta
      pictureUrl: $pictureUrl
    ) {
      id
      phoneNumber
    }
  }
`;

export async function updateGraphMemberPhone(
  params: { graphMemberId?: string | null; email: string; phone: string },
  accessToken: string,
): Promise<{ graphMemberId: string; phone: string }> {
  const trimmedPhone = params.phone.trim();
  const id = params.graphMemberId?.trim() || undefined;
  const email = params.email.trim().toLowerCase();

  let fetchQuery: string;
  const fetchVars: Record<string, unknown> = {};

  if (id) {
    fetchQuery = `
      query GetMemberDetailsById($id: ID!) {
        members(where: { id: { eq: $id } }, limit: 1) {
          ${MEMBER_DETAILS_FOR_UPDATE_SELECTION}
        }
      }
    `;
    fetchVars.id = id;
  } else {
    fetchQuery = `
      query GetMemberDetailsByEmail($email: String!) {
        members(where: { email: { eq: $email } }, limit: 1) {
          ${MEMBER_DETAILS_FOR_UPDATE_SELECTION}
        }
      }
    `;
    fetchVars.email = email;
  }

  const fetched = await graphRequest<{ members?: RawGraphMember[] }>(
    fetchQuery,
    fetchVars,
    accessToken,
  );
  const member = Array.isArray(fetched.members) ? fetched.members[0] : null;
  if (!member?.id) {
    throw new FlcGraphError('Could not find this user in the FLC Directory.', { status: 404 });
  }

  const firstName = member.firstName?.trim() || '';
  const lastName = member.lastName?.trim() || '';
  const gender = member.gender?.gender?.trim() || '';
  const maritalStatus = member.maritalStatus?.status?.trim() || '';
  const bacentaId = member.bacenta?.id?.trim() || member.bacentaSummary?.id?.trim() || '';

  if (!firstName || !lastName || !gender || !maritalStatus || !bacentaId) {
    throw new FlcGraphError(
      "This member's FLC Directory profile is missing required details (such as gender, marital status, or bacenta). Update their profile in Synago first.",
      { status: 400 },
    );
  }

  const mutationVars: Record<string, unknown> = {
    id: member.id,
    firstName,
    middleName: member.middleName ?? null,
    lastName,
    email: member.email?.trim().toLowerCase() || null,
    phoneNumber: trimmedPhone,
    whatsappNumber: member.whatsappNumber ?? null,
    dob: member.dob?.date ?? null,
    maritalStatus,
    gender,
    occupation: member.occupation?.occupation ?? null,
    bacenta: bacentaId,
    pictureUrl: member.pictureUrl ?? '',
  };

  try {
    const updated = await graphRequest<{
      UpdateMemberDetails?: { id?: string | null; phoneNumber?: string | null } | null;
    }>(UPDATE_MEMBER_DETAILS_MUTATION, mutationVars, accessToken);

    const updatedNode = updated.UpdateMemberDetails;
    if (!updatedNode?.id) {
      throw new FlcGraphError('The FLC Directory did not confirm the phone number update.', {
        status: 502,
      });
    }

    return {
      graphMemberId: updatedNode.id,
      phone: updatedNode.phoneNumber?.trim() || trimmedPhone,
    };
  } catch (err) {
    if (err instanceof FlcGraphError && err.isForbidden) {
      throw new FlcGraphError(
        "The FLC Directory rejected this phone update because your account does not have Synago edit permission for this member's church scope.",
        { status: 403, code: err.code ?? 'FORBIDDEN', isForbidden: true },
      );
    }
    throw err;
  }
}

export interface SyncableLocalUser {
  id: string;
  email: string;
  name?: string | null;
  title?: string | null;
  image?: string | null;
  phone: string | null;
  graphMemberId: string | null;
}

export interface SyncLocalUserResult<T = Record<string, unknown>> {
  user: T;
  emailConflict: boolean;
  changedFields: string[];
}

/**
 * Safely propagates FLC Member Graph fields (including UUID link and email changes)
 * onto an existing CI Office Postgres User row without touching roles/orgs/archive state.
 */
export async function syncLocalUserWithGraphMember<T = Awaited<ReturnType<typeof prisma.user.update>>>(
  existingUser: SyncableLocalUser,
  member: FlcGraphMember,
  options: { include?: Record<string, unknown>; select?: Record<string, unknown> } = {},
): Promise<SyncLocalUserResult<T>> {
  const nextEmail = member.email.trim().toLowerCase();
  const nextPhone = member.phone ?? existingUser.phone;

  // Guard: prevent linking one Graph UUID to two different Postgres users.
  if (existingUser.graphMemberId !== member.id) {
    const duplicateGraphUser = await prisma.user.findFirst({
      where: {
        graphMemberId: member.id,
        id: { not: existingUser.id },
      },
      select: { id: true, email: true },
    });
    if (duplicateGraphUser) {
      throw new FlcGraphError(
        `This FLC Directory member is already linked to another CI Office user (${duplicateGraphUser.email}).`,
        { status: 409, code: 'CONFLICT' },
      );
    }
  }

  // Guard: keep existing email if another Postgres row already owns the new email.
  let emailConflict = false;
  let resolvedEmail = existingUser.email.trim().toLowerCase();
  if (nextEmail !== resolvedEmail) {
    const duplicateEmailUser = await prisma.user.findFirst({
      where: {
        email: nextEmail,
        id: { not: existingUser.id },
      },
      select: { id: true },
    });
    if (duplicateEmailUser) {
      emailConflict = true;
    } else {
      resolvedEmail = nextEmail;
    }
  }

  const changedFields: string[] = [];
  if (existingUser.graphMemberId !== member.id) changedFields.push('graphMemberId');
  if ((existingUser.name ?? null) !== member.fullName) changedFields.push('name');
  if ((existingUser.title ?? null) !== member.title) changedFields.push('title');
  if ((existingUser.image ?? null) !== member.image) changedFields.push('image');
  if ((existingUser.phone ?? null) !== nextPhone) changedFields.push('phone');
  if (existingUser.email.trim().toLowerCase() !== resolvedEmail) changedFields.push('email');

  const updated = await prisma.user.update({
    where: { id: existingUser.id },
    data: {
      graphMemberId: member.id,
      name: member.fullName,
      title: member.title,
      image: member.image,
      phone: nextPhone,
      email: resolvedEmail,
      updatedAt: new Date(),
    },
    ...(options.include ? { include: options.include } : {}),
    ...(options.select ? { select: options.select } : {}),
  } as Parameters<typeof prisma.user.update>[0]);

  return { user: updated as T, emailConflict, changedFields };
}

export const GRAPH_USER_SYNC_TTL_MS = 5 * 60 * 1000;
export const GRAPH_BATCH_SYNC_TTL_MS = 15 * 60 * 1000;

export function isUserSyncStale(
  user: { graphMemberId: string | null; updatedAt?: Date | string | null },
  ttlMs: number = GRAPH_USER_SYNC_TTL_MS,
): boolean {
  if (!user.graphMemberId) return true;
  if (!user.updatedAt) return true;
  const updatedMs = user.updatedAt instanceof Date ? user.updatedAt.getTime() : Date.parse(user.updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return Date.now() - updatedMs >= ttlMs;
}

export interface SyncedUserFields {
  name: string | null;
  title: string | null;
  image: string | null;
  phone: string | null;
  email: string;
  graphMemberId: string | null;
}

/**
 * Automatically refreshes a single local user from the FLC Member Graph when
 * their profile is stale (stateless TTL using Postgres `updatedAt`). Never
 * throws — callers always fall back to the existing DB row.
 */
export async function autoSyncUserFromGraph<T = Awaited<ReturnType<typeof prisma.user.update>>>(
  user: SyncableLocalUser & { updatedAt?: Date | string | null },
  accessToken: string | null | undefined,
  options: { ttlMs?: number; include?: Record<string, unknown>; select?: Record<string, unknown> } = {},
): Promise<T | null> {
  if (!isFlcGraphConfigured() || !accessToken?.trim()) return null;
  if (!isUserSyncStale(user, options.ttlMs ?? GRAPH_USER_SYNC_TTL_MS)) return null;

  try {
    const member = await getGraphMemberByEmailOrId(
      { id: user.graphMemberId ?? undefined, email: user.email },
      accessToken,
    );
    if (!member) return null;
    const { user: updated } = await syncLocalUserWithGraphMember<T>(user, member, {
      include: options.include,
      select: options.select,
    });
    return updated;
  } catch (err) {
    console.warn('[flc-graph] autoSyncUserFromGraph skipped:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Automatically refreshes up to 50 stale users in a single batch from the FLC
 * Member Graph during `GET /api/users`. Returns a map of updated identity
 * fields keyed by local Postgres `user.id`. Never throws.
 */
export async function autoSyncUsersBatchFromGraph(
  users: Array<SyncableLocalUser & { updatedAt?: Date | string | null }>,
  accessToken: string | null | undefined,
  ttlMs: number = GRAPH_BATCH_SYNC_TTL_MS,
): Promise<Map<string, SyncedUserFields>> {
  const updates = new Map<string, SyncedUserFields>();
  if (!isFlcGraphConfigured() || !accessToken?.trim()) return updates;

  const stale = users.filter((u) => isUserSyncStale(u, ttlMs)).slice(0, BATCH_CHUNK_SIZE);
  if (stale.length === 0) return updates;

  try {
    const ids = stale.map((u) => u.graphMemberId).filter((v): v is string => Boolean(v));
    const emails = stale.filter((u) => !u.graphMemberId).map((u) => u.email.toLowerCase());
    const phones = stale.filter((u) => !u.graphMemberId && u.phone).map((u) => u.phone as string);

    const { byId, byEmail, byPhone } = await getGraphMembersByIdsAndEmails(
      { ids, emails, phones },
      accessToken,
    );

    for (const user of stale) {
      let member = user.graphMemberId ? byId.get(user.graphMemberId) : undefined;
      if (!member && !user.graphMemberId) {
        member = byEmail.get(user.email.toLowerCase());
      }
      if (!member && !user.graphMemberId && user.phone) {
        const key = normalizePhoneKey(user.phone);
        const bucket = key ? byPhone.get(key) ?? [] : [];
        if (bucket.length === 1) member = bucket[0];
      }
      if (!member) continue;

      try {
        const { user: updated } = await syncLocalUserWithGraphMember<SyncedUserFields>(
          user,
          member,
          {
            select: {
              name: true,
              title: true,
              image: true,
              phone: true,
              email: true,
              graphMemberId: true,
            },
          },
        );
        updates.set(user.id, updated);
      } catch (err) {
        console.warn('[flc-graph] autoSyncUsersBatchFromGraph row skipped:', err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.warn('[flc-graph] autoSyncUsersBatchFromGraph skipped:', err instanceof Error ? err.message : err);
  }

  return updates;
}

export async function upsertUserFromGraphMember(member: FlcGraphMember) {
  const email = member.email.trim().toLowerCase();
  const existing = await prisma.user.findFirst({
    where: {
      OR: [{ graphMemberId: member.id }, { email }],
    },
  });

  if (existing) {
    const { user: updated } = await syncLocalUserWithGraphMember(existing, member);
    return { user: updated, created: false };
  }

  const created = await prisma.user.create({
    data: {
      id: crypto.randomUUID(),
      graphMemberId: member.id,
      name: member.fullName,
      title: member.title,
      email,
      phone: member.phone,
      image: member.image,
      password: null,
      updatedAt: new Date(),
    },
  });
  return { user: created, created: true };
}
