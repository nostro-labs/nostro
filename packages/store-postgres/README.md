# @nostro-labs/store-postgres

PostgreSQL store for [nostro](https://github.com/nostro-labs/nostro). Passes the same Store
conformance suite as nostro's in-memory store.

```sh
npm install @nostro-labs/nostro @nostro-labs/store-postgres
```

```ts
import { PostgresStore } from '@nostro-labs/store-postgres'

const store = new PostgresStore({ connectionString: process.env.DATABASE_URL, schema: 'nostro' })
await store.migrate() // creates the schema and applies pending migrations; safe to run concurrently
```

- Amounts are `NUMERIC(40,0)` raw units plus decimals, never floats.
- Uniqueness, positive amounts and closed value sets are enforced by the database as well as in code.
- Concurrent workers are safe: each tenant-scoped `StoreTx` read or write takes one transaction-scoped
  advisory tenant lock before row locks or inserts. Cursor reads also hold the cursor row until commit.
- Event writers, movements, expectations, exceptions and journal rows get store-assigned `seq` values
  while that tenant lock is held, so `afterSeq` paging follows commit order.
- If PostgreSQL detects a deadlock (`40P01`), the store rolls back and retries the whole transaction up to
  three times. The transaction callback may run more than once; keep external side effects
  outside it. Transactions touching more than one tenant follow the same retry rule.
- Text memos are stored as bytes, because a Stellar text memo can contain NUL and a PostgreSQL
  `text` column cannot.
- The journal's cash and issued lines are checked again at COMMIT by a deferred trigger. Using exact
  `NUMERIC` arithmetic, a movement's cumulative balance-role lines must net to zero or to the
  movement's signed amount; a raw insert that breaks this fails when the transaction commits.
- **Schema integrity:** Every applied migration is stored with its SHA-256 checksum in `migrations`.
  `migrate()` and the first `transaction()` refuse a newer database with `SchemaVersionError`, and
  `migrate()` refuses an edited migration with `SchemaChecksumError`. `store.checkSchema()` (and
  `nostro migrate --check`) compares tables, columns, indexes, constraints and triggers against a
  fresh migration in a rolled-back transaction without modifying anything.

- **Batched writes:** `insertMovements()`, `insertExpectations()`, and `emitAll()` run with a fixed
  number of statements per batch (up to 1,000 rows per statement). Entity assignments and existence
  checks are resolved in single bulk queries, and queries on a connection always run sequentially.

Pass `pool` instead of `connectionString` to share a pool you manage; the store will not end it.

## Row-level security (opt-in)

The migrations enable and **force** RLS on every tenant-scoped table. The `migrations`, `networks`
and `token_registrations` tables are shared by every tenant and unforced. Two policies govern each
tenant table: one requires `tenant_id = current_setting('nostro.tenant', true)` for both `USING` and
`WITH CHECK`, and the other keeps owner access working, since `FORCE` also applies to the owner;
never grant the app role membership in the owner role. `migrate()` runs as the pool's login role and
relies on that owner policy, so run it as the schema owner. (Earlier releases also had a migration
policy opened by a session setting; any session could set it, so a migration drops it.)
`tenant_removals`, the record of removed tenants, has RLS forced with the owner policy alone: it
outlives the tenant it names, so the app role reads and writes none of it, and `removeTenant` runs
as the pool's login role.

```ts
import { PostgresStore } from '@nostro-labs/store-postgres'

const store = new PostgresStore({
  connectionString: process.env.APP_DATABASE_URL,
  rls: { enabled: true, appRole: 'nostro_app', tenantSetting: 'nostro.tenant' },
})
await store.migrate() // run this once as the schema owner, not as the app role

const receipt = await store.forTenant('acme').getMovement(movementId)
await store.transaction('acme', (tx) => tx.insertMovements([movement]))
```

Create a dedicated role with `NOBYPASSRLS`, grant it only DML on the schema, and let the migration
role connect to the pool:

```sql
CREATE ROLE nostro_app NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA nostro TO nostro_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA nostro TO nostro_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA nostro TO nostro_app;
```

The pool user must be a superuser or a member of `appRole` so the store can `SET LOCAL ROLE` to it.
Owners and superusers bypass RLS (a superuser bypasses even `FORCE ROW LEVEL SECURITY`), so never
give the app role `BYPASSRLS` or ownership of the tables. Without `rls.enabled`, the store does not
set the tenant GUC or adopt a role and behaves as before; a non-superuser owner of a forced table
needs `BYPASSRLS` for that legacy mode.

With RLS enabled each call's tenant is written to a transaction-local GUC. A `transaction(tenantId,
fn)` pins its tenant: a second tenant in the same transaction throws instead of silently writing
another tenant's rows. Reads outside a transaction get a short `BEGIN READ ONLY` / `set_config` /
query / `COMMIT` cycle on a pooled client, so a single read has slightly more round trips than in
the default mode. API keys are the exception: a key's digest is what decides the tenant, so with no
tenant in scope, finding a key by its digest, listing every key, revoking a key by id and recording
its use run as the pool's login role, which must own the tables (or bypass RLS) for them to find
anything. Inside a tenant they see only that tenant's keys. `forTenant(id)` binds the tenant for reads and for `transaction`. Keep
`tenantSetting` at its default unless the policies were retargeted by `migrate()` with the same
value; only lowercase letters, digits, `_` and `.` are accepted.

### What RLS does and does not isolate

The store adopts the app role with `SET LOCAL ROLE` on connections that log in as a more privileged
role, and runs the API-key paths with `SET LOCAL ROLE NONE`. Any SQL that runs on those connections
can do the same, so RLS on this pool protects against a query that forgets its tenant, not against
someone who can run their own SQL there. For isolation against that, serve tenant traffic from a pool
whose **login** role is the `NOBYPASSRLS` app role itself, with no membership in the owner role, and
run migrations, API-key lookups by digest, key listing and tenant removal from a separate operator
pool that logs in as the owner.

Two transaction-local settings relax the append-only triggers:

- `nostro.tenant_removal` lets `removeTenant` delete a tenant's journal, events, API-write audit and
  charts. The triggers honour it only for the table owner (or a member or superuser), so the app role
  cannot use it.
- `nostro.event_prune` lets `pruneEventsBefore` delete old events, and it runs as the app role. Any
  session that can delete from `events` can set it; under RLS that reaches only its own tenant's
  events. Treat it as a guard against accidental deletes, not as access control.

**Status:** 0.1.0, early: tested, and run against real testnet accounts, but the API may change before 1.0.
