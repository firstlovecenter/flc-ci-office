/**
 * Map existing CI Office Postgres users to their FLC Member Graph UUIDs
 * (`User.graphMemberId`) and propagate profile updates from Synago.
 *
 * Usage:
 *   node scripts/map-graph-users.mjs                       # dry-run (default)
 *   node scripts/map-graph-users.mjs --apply               # write updates to Postgres
 *   node scripts/map-graph-users.mjs --include-archived    # include archived users
 *   node scripts/map-graph-users.mjs --token=<jwt>         # explicit FLC access token
 *   node scripts/map-graph-users.mjs --use-env-login       # log in via AUTH_API_URL using env creds
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const INCLUDE_ARCHIVED = process.argv.includes('--include-archived');
const USE_ENV_LOGIN = process.argv.includes('--use-env-login');
const TOKEN_ARG = process.argv.find((a) => a.startsWith('--token='))?.slice('--token='.length).trim();

const MEMBER_GRAPHQL_URL = process.env.MEMBER_GRAPHQL_URL?.trim();
const AUTH_API_URL = process.env.AUTH_API_URL?.trim().replace(/\/+$/, '').replace(/\/login$/i, '');
const AUTH_API_KEY = process.env.AUTH_API_KEY?.trim();

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL in environment.');
  process.exit(1);
}
if (!MEMBER_GRAPHQL_URL) {
  console.error('Missing MEMBER_GRAPHQL_URL in environment.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

const BATCH_SIZE = 50;

const MEMBER_FIELDS = `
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

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function normalizePhoneKey(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D+/g, '');
  if (digits.length < 7) return null;
  return digits.length > 9 ? digits.slice(-9) : digits;
}

const TITLE_RANK = {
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

function titleRank(title) {
  const key = String(title || '').trim().toLowerCase().replace(/\.+$/, '');
  return Object.prototype.hasOwnProperty.call(TITLE_RANK, key) ? TITLE_RANK[key] : -1;
}

function pickHighestTitle(currentTitle, titles) {
  const candidates = [];
  if (typeof currentTitle === 'string' && currentTitle.trim()) candidates.push(currentTitle.trim());
  if (Array.isArray(titles)) {
    for (const entry of titles) {
      if (typeof entry?.name === 'string' && entry.name.trim()) candidates.push(entry.name.trim());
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

function normalizeMember(raw) {
  if (!raw?.id || !raw?.email) return null;
  const firstName = typeof raw.firstName === 'string' ? raw.firstName.trim() : '';
  const middleName = typeof raw.middleName === 'string' && raw.middleName.trim() ? raw.middleName.trim() : null;
  const lastName = typeof raw.lastName === 'string' ? raw.lastName.trim() : '';
  const email = raw.email.trim().toLowerCase();
  const fullName =
    (typeof raw.fullName === 'string' && raw.fullName.trim()) ||
    [firstName, middleName, lastName].filter(Boolean).join(' ').trim() ||
    email;
  const title = pickHighestTitle(raw.currentTitle, raw.title);
  const phoneNumber = typeof raw.phoneNumber === 'string' && raw.phoneNumber.trim() ? raw.phoneNumber.trim() : null;
  const whatsappNumber = typeof raw.whatsappNumber === 'string' && raw.whatsappNumber.trim() ? raw.whatsappNumber.trim() : null;
  const image = typeof raw.pictureUrl === 'string' && raw.pictureUrl.trim() ? raw.pictureUrl.trim() : null;

  return {
    id: raw.id.trim(),
    email,
    fullName,
    title,
    phone: phoneNumber || whatsappNumber || null,
    whatsappNumber,
    image,
  };
}

async function resolveAccessToken() {
  if (TOKEN_ARG) return TOKEN_ARG;
  if (process.env.FLC_ACCESS_TOKEN?.trim()) return process.env.FLC_ACCESS_TOKEN.trim();

  const email =
    process.env.FLC_ADMIN_EMAIL?.trim() ||
    (USE_ENV_LOGIN ? process.env.Test_user?.trim() : '');
  const password =
    process.env.FLC_ADMIN_PASSWORD ||
    (USE_ENV_LOGIN ? (process.env.real_user_password || process.env.test_password || '') : '');

  if (email && password && AUTH_API_URL) {
    const res = await fetch(`${AUTH_API_URL}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(AUTH_API_KEY ? { 'x-api-key': AUTH_API_KEY } : {}),
      },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      throw new Error(`FLC Auth login failed (HTTP ${res.status}).`);
    }
    const data = await res.json();
    const token = data?.tokens?.accessToken ?? data?.accessToken;
    if (!token) throw new Error('FLC Auth login succeeded but returned no accessToken.');
    return token;
  }

  throw new Error(
    'Provide an FLC access token via --token=<jwt>, FLC_ACCESS_TOKEN, or FLC_ADMIN_EMAIL/FLC_ADMIN_PASSWORD (or --use-env-login).',
  );
}

async function graphQuery(query, variables, token) {
  const res = await fetch(MEMBER_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload) {
    throw new Error(`GraphQL HTTP ${res.status}`);
  }
  if (payload.errors?.length) {
    throw new Error(`GraphQL error: ${payload.errors[0].message}`);
  }
  return payload.data;
}

async function main() {
  console.log(`Mode: ${APPLY ? 'APPLY (writing to Postgres)' : 'DRY-RUN (no writes)'}`);
  const token = await resolveAccessToken();

  const users = await prisma.user.findMany({
    where: INCLUDE_ARCHIVED ? {} : { archived: false },
    select: {
      id: true,
      email: true,
      name: true,
      title: true,
      image: true,
      phone: true,
      graphMemberId: true,
    },
    orderBy: { email: 'asc' },
  });

  console.log(`Loaded ${users.length} Postgres user(s) (${INCLUDE_ARCHIVED ? 'all' : 'active only'}).`);

  const byId = new Map();
  const byEmail = new Map();
  const byPhone = new Map();

  const record = (raw) => {
    const m = normalizeMember(raw);
    if (!m) return;
    byId.set(m.id, m);
    byEmail.set(m.email, m);
    const seen = new Set();
    for (const candidate of [m.phone, m.whatsappNumber, raw?.phoneNumber]) {
      const key = normalizePhoneKey(candidate);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const list = byPhone.get(key) ?? [];
      if (!list.some((x) => x.id === m.id)) {
        list.push(m);
        byPhone.set(key, list);
      }
    }
  };

  const ids = [...new Set(users.map((u) => u.graphMemberId).filter(Boolean))];
  const emails = [...new Set(users.filter((u) => !u.graphMemberId).map((u) => u.email.toLowerCase()))];
  const phones = [...new Set(users.filter((u) => !u.graphMemberId && u.phone).map((u) => u.phone))];

  for (const batch of chunk(ids, BATCH_SIZE)) {
    const data = await graphQuery(
      `query BatchById($ids: [ID!]!) { members(where: { id: { in: $ids } }, limit: ${BATCH_SIZE}) { ${MEMBER_FIELDS} } }`,
      { ids: batch },
      token,
    );
    for (const raw of data.members ?? []) record(raw);
  }

  for (const batch of chunk(emails, BATCH_SIZE)) {
    const data = await graphQuery(
      `query BatchByEmail($emails: [String!]!) { members(where: { email: { in: $emails } }, limit: ${BATCH_SIZE}) { ${MEMBER_FIELDS} } }`,
      { emails: batch },
      token,
    );
    for (const raw of data.members ?? []) record(raw);
  }

  for (const batch of chunk(phones, BATCH_SIZE)) {
    const data = await graphQuery(
      `query BatchByPhone($phones: [String!]!) {
        members(
          where: { OR: [{ phoneNumber: { in: $phones } }, { whatsappNumber: { in: $phones } }] }
          limit: ${BATCH_SIZE * 2}
        ) { ${MEMBER_FIELDS} }
      }`,
      { phones: batch },
      token,
    );
    for (const raw of data.members ?? []) record(raw);
  }

  const assigned = new Map();
  for (const u of users) {
    if (u.graphMemberId) assigned.set(u.graphMemberId, u.id);
  }

  const newlyMapped = [];
  const synced = [];
  const unmatched = [];
  const conflicts = [];
  let unchanged = 0;

  for (const u of users) {
    let match = null;
    let matchedBy = null;

    if (u.graphMemberId) {
      match = byId.get(u.graphMemberId) ?? null;
      if (match) matchedBy = 'id';
    } else {
      match = byEmail.get(u.email.toLowerCase()) ?? null;
      if (match) {
        matchedBy = 'email';
      } else {
        const key = normalizePhoneKey(u.phone);
        const bucket = key ? byPhone.get(key) ?? [] : [];
        if (bucket.length === 1) {
          match = bucket[0];
          matchedBy = 'phone';
        } else if (bucket.length > 1) {
          conflicts.push({ email: u.email, reason: `Phone matches ${bucket.length} Graph members` });
          continue;
        }
      }
    }

    if (!match) {
      unmatched.push(u);
      continue;
    }

    const owner = assigned.get(match.id);
    if (owner && owner !== u.id) {
      conflicts.push({ email: u.email, reason: `Graph UUID ${match.id} already linked to user ${owner}` });
      continue;
    }
    assigned.set(match.id, u.id);

    const nextPhone = match.phone ?? u.phone;
    const diffs = [];
    if (u.graphMemberId !== match.id) diffs.push('graphMemberId');
    if ((u.name ?? null) !== match.fullName) diffs.push('name');
    if ((u.title ?? null) !== match.title) diffs.push('title');
    if ((u.image ?? null) !== match.image) diffs.push('image');
    if ((u.phone ?? null) !== nextPhone) diffs.push('phone');
    if (u.email.toLowerCase() !== match.email.toLowerCase()) diffs.push('email');

    if (matchedBy === 'id' && diffs.length === 0) {
      unchanged += 1;
      continue;
    }

    let resolvedEmail = u.email.toLowerCase();
    let emailConflict = false;
    if (match.email.toLowerCase() !== resolvedEmail) {
      const taken = await prisma.user.findFirst({
        where: { email: match.email.toLowerCase(), id: { not: u.id } },
        select: { id: true },
      });
      if (taken) emailConflict = true;
      else resolvedEmail = match.email.toLowerCase();
    }

    if (APPLY) {
      await prisma.user.update({
        where: { id: u.id },
        data: {
          graphMemberId: match.id,
          name: match.fullName,
          title: match.title,
          image: match.image,
          phone: nextPhone,
          email: resolvedEmail,
          updatedAt: new Date(),
        },
      });
    }

    if (matchedBy === 'id') {
      synced.push({ userId: u.id, email: resolvedEmail, graphMemberId: match.id, diffs, emailConflict });
    } else {
      newlyMapped.push({
        userId: u.id,
        email: u.email,
        graphMemberId: match.id,
        graphName: match.fullName,
        matchedBy,
        diffs,
        emailConflict,
      });
    }
  }

  console.log('\n=== Summary ===');
  console.log(`Newly mapped: ${newlyMapped.length}`);
  console.log(`Updated from Synago: ${synced.length}`);
  console.log(`Unchanged: ${unchanged}`);
  console.log(`Unmatched: ${unmatched.length}`);
  console.log(`Conflicts: ${conflicts.length}`);

  if (newlyMapped.length) {
    console.log('\n--- Newly Mapped ---');
    for (const row of newlyMapped) {
      console.log(`  [${row.matchedBy}] ${row.email} -> ${row.graphMemberId} (${row.graphName})${row.emailConflict ? ' [email conflict kept old]' : ''}`);
    }
  }
  if (synced.length) {
    console.log('\n--- Updated from Synago ---');
    for (const row of synced) {
      console.log(`  ${row.email} (${row.graphMemberId}): ${row.diffs.join(', ')}${row.emailConflict ? ' [email conflict kept old]' : ''}`);
    }
  }
  if (unmatched.length) {
    console.log('\n--- Unmatched (link manually in Edit User) ---');
    for (const u of unmatched) {
      console.log(`  ${u.email} | ${u.name || '—'} | ${u.phone || '—'}`);
    }
  }
  if (conflicts.length) {
    console.log('\n--- Conflicts ---');
    for (const c of conflicts) {
      console.log(`  ${c.email}: ${c.reason}`);
    }
  }

  if (!APPLY && (newlyMapped.length || synced.length)) {
    console.log('\nDry-run complete. Re-run with --apply to save these changes.');
  }
}

main()
  .catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
