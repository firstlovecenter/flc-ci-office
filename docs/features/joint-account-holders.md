# Accounts with several holders

An account can be held by any number of people. All holders are equal: there is
no primary holder, and any of them can request a withdrawal alone. A manager
still approves every request.

A holder is a `UserRole` row with the role `COUNCIL_LEADER` on the account. No
schema change was needed for joint accounts.

## Rules

| Topic | Rule |
| --- | --- |
| Requesting | Any holder, alone |
| Cancelling | Only the person who made the request |
| Missing receipts | Block new requests by **every** holder of the account |
| Uploading a receipt | Any holder of the account, the requester, or a manager |
| Alerts | Sent to every holder, once per phone number |
| Removing a holder | Takes away access only. Their history stays |

### Missing receipts

An approved withdrawal with no receipt after 24 hours blocks the account. If it
blocked only the requester, co-holders could keep withdrawing around it.

Requests by a **removed** holder still count, so removing someone does not lift
the block. Upload the receipt or have a manager waive it. Entries made by
managers, transfers, charges and public requests never count. See
`getAccountOverdueReceipts` in `src/lib/receipt-compliance.ts`.

### Removing a holder

The confirmation shows what they still have open. Pending requests stay in the
approval queue until a manager decides them. If they hold another account, they
are switched to it. Removing the last holder is allowed.

## Endpoints

All need an admin role with the account in scope. Closed accounts are refused.

| Endpoint | Does |
| --- | --- |
| `GET /api/organisations/:id/holders` | Holders, with pending requests and missing receipts for each |
| `POST /api/organisations/:id/holders` | Adds one: `{ userId }` or `{ graphMemberId }` |
| `DELETE /api/organisations/:id/holders/:userId` | Removes one |

Each change and its audit entry are saved in one transaction.

`PUT /api/organisations/:id` no longer changes an account's holders. It returns
409 if asked to, so an old browser tab cannot replace one holder unseen. Churches
still set their one leader there. Opening an account still takes one optional
holder; add others afterwards.

## Balance locking

Two holders can submit at the same moment. Any code that checks a balance and
then writes against it must do both inside one transaction, after `lockAccount`:

```ts
await prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const available = await getOrganisationAvailableBalance(accountId, undefined, tx);
    // check, then write with tx
}, LOCK_TX);
```

Pass `tx` to the balance function, or the read happens outside the lock.
Requests, approvals, transfers, public requests and account closure all do this.
Approvals also update only a row that is still `PENDING`, so one request cannot
be decided twice.

## Tests

`src/lib/joint-accounts.db.test.ts` runs the real route handlers against
Postgres, including simultaneous requests. It is skipped unless
`TEST_DATABASE_URL` is set. It empties the tables, so it only accepts a local
database whose name ends in `_test`. Setup is at the top of the file.
