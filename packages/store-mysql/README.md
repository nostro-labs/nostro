# @nostro-labs/store-mysql

MySQL store for [nostro](https://github.com/nostro-labs/nostro). Passes the same Store
conformance suite as nostro's in-memory store. Requires MySQL 8.0.16 or newer; MariaDB is
not supported (CHECK constraints and trigger semantics differ).

```sh
npm install @nostro-labs/nostro @nostro-labs/store-mysql
```

```ts
import { MysqlStore } from '@nostro-labs/store-mysql'

const store = new MysqlStore({
  connectionString: process.env.MYSQL_URL,
  database: 'nostro',
})
await store.migrate() // creates the database and applies pending migrations; safe to run concurrently
```

- Amounts are `DECIMAL(40,0)` raw units plus decimals, never floats.
- Uniqueness, positive amounts and closed value sets are enforced by the database as well as in code.
- Concurrent workers are safe: rows a write depends on are locked with `SELECT ... FOR UPDATE` inside
  a `READ COMMITTED` transaction. Per-tenant locks are rows in `event_locks`, held until commit.
- Event writers serialize per tenant. A deadlock (`errno 1213`) rolls the transaction back and retries
  it up to three times, so the callback may run more than once; keep side effects outside it.
- Text memos are stored as BLOBs, because a Stellar text memo can contain NUL and a MySQL `TEXT`
  column must not be relied on to preserve it through every client and collation.
- JSON payloads are stored as `LONGTEXT` with binary collation and parsed in the application.
- **Schema integrity:** Every applied migration is stored with its SHA-256 checksum in `migrations`.
  `migrate()` and the first `transaction()` refuse a newer database with `SchemaVersionError`, and
  `migrate()` refuses an edited migration with `SchemaChecksumError`. `store.checkSchema()` (and
  `nostro migrate --check`) compares tables, columns, indexes, constraints and triggers against a
  fresh migration without modifying anything.

- **Batched writes:** `insertMovements()`, `insertExpectations()`, and `emitAll()` run with a fixed
  number of statements per batch, splitting at 1,000 rows or 2 MiB per statement (well below
  `max_allowed_packet`). Entity assignments and existence checks are resolved in single bulk queries.

Pass `pool` instead of `connectionString` to share a pool you manage; the store will not end it.

Query parameters on the connection string become mysql2 connection options. An option that takes
true or false (`allowPublicKeyRetrieval`, `compress`, `ssl` and the rest of mysql2's) must be `true`,
`false`, `1` or `0`; any other value is refused, so a typo cannot turn an option on. `pipelining` also
takes a depth. The store sets `supportBigNumbers=true`, `bigNumberStrings=true`,
`decimalNumbers=false` and `multipleStatements=false` itself: a connection string may repeat them but
not change them. The first three keep amounts and sequence numbers exact, and the store never sends
more than one statement at a time, so `multipleStatements=true` is refused.

Each new connection of the pool has `NO_BACKSLASH_ESCAPES` removed from its session `sql_mode`, since
mysql2 escapes values with backslashes; every other mode is kept. A mysql2 pool you pass in gets the
same treatment for connections it opens afterwards, so pass it before it has opened any; an object
without pool events is used as given.

## Privileges and settings

The database user needs the following on the nostro database:

```sql
CREATE USER 'nostro_user'@'%' IDENTIFIED BY 'strong_password';
GRANT ALL PRIVILEGES ON `nostro`.* TO 'nostro_user'@'%';
-- Required for trigger creation when the binary log is enabled (MySQL default):
GRANT TRIGGER ON `nostro`.* TO 'nostro_user'@'%';
FLUSH PRIVILEGES;
```

If the binary log is enabled (the default on most MySQL 8.0 setups) and the user does not have
`SUPER`, MySQL also refuses to create triggers unless one of these holds. With the binary log off,
or for a user with `SUPER`, neither is needed:

- **Option A** — give the user `SUPER`:
  ```sql
  GRANT SUPER ON *.* TO 'nostro_user'@'%';
  ```
- **Option B** — an administrator sets the global variable. It relaxes the check for every user
  who can create triggers or stored functions, not only nostro's:
  ```sql
  SET GLOBAL log_bin_trust_function_creators = 1;
  ```

`migrate()` probes trigger creation on a scratch table, which it drops again, before changing the
schema. If MySQL refuses, it stops with a message that says which of the two cases applies.

**Resumable migrations.** Each migration version is recorded _after_ its statements finish. DDL
helpers check `information_schema` before executing, so a deployment stopped mid-migration can be
re-run and will only apply the remaining statements. A database left stuck by an earlier release
will finish correctly with the new code.

**Status:** 0.1.0, early: API may change before 1.0.

## Connecting to MySQL 8 without TLS

MySQL 8 authenticates with `caching_sha2_password` by default. Until the server has cached a
user's password (for example after a restart), logging in over a connection without TLS needs
the server's RSA public key. The MySQL driver no longer fetches that key over an unencrypted
connection, because anyone on the network path could substitute their own key and learn the
password. Choose one, as query parameters on the connection string:

- **TLS** (recommended): `mysql://user:password@host/nostro?ssl=true`. The server's certificate must
  be trusted by Node (add a private CA with `NODE_EXTRA_CA_CERTS`) and must name the host in the URL.
  Use a host name: for an IP address the driver checks the certificate against `localhost`. For other
  TLS settings, such as a client certificate, pass a mysql2 `pool` with your own `ssl` options.
- **A trusted local link only**, such as a test database on 127.0.0.1:
  `mysql://user:password@127.0.0.1/nostro?allowPublicKeyRetrieval=true`.
