# Tenant Dump and Load

`dumpTenant()` and `loadTenant()` (and `nostro dump` / `nostro load`) carry one tenant's complete books from one store to another — for example, moving from SQLite to PostgreSQL or MySQL.

## NDJSON Format (Version 2)

1. **Header (line 1):**
   ```json
   {"kind":"header","version":2,"tenantId":"acme","omittedApiKeys":2}
   ```
2. **Records (lines 2..N-1):** One JSON object per line with `"kind"` and `"data"`:
   `entity`, `account_entity`, `account_opening`, `tenant_chart`, `watched_account`, `discovery_rule`, `ignored_discovered_account`, `wallet_limit`, `sync_state`, `schedule`, `expectation`, `movement`, `allocation`, `movement_source_record`, `movement_confirmation`, `claimable_balance`, `exception`, `decision`, `internal_transfer_link`, `refund_link`, `movement_valuation`, `journal_period`, `journal_entry`, `export_batch`, `accrual_mode`, `event`, `event_prune_state`, `cursor`, `delivery_attempt`, `rewind`, `webhook_retry_state`, `parked_event`.
3. **Footer (last line):**
   ```json
   {"kind":"footer","counts":{"movement":120,"event":45},"sha256":"<hex>"}
   ```
   `sha256` covers every byte before the footer line.

## Guarantees and Caveats

- **Stop writers before dumping.** `dumpTenant()` reads page-by-page and fails if the tenant's latest event `seq` changes between start and end.
- **Transactional load.** `loadRecords()` writes everything in one database transaction, refuses any tenant that already has records, and runs `checkMovement()` on every loaded movement before committing.
- **`seq` translation:** Ids, timestamps, posting numbers, and event ids stay the same; the target assigns new `seq` values in the original order. Webhook consumer cursors (`eventCursorKey`) are translated to the new `seq` values automatically so delivery continues without missing or duplicating events.
- **API client `seq` cursors:** A `seq` position saved externally by an API client (`?after=<seq>`) is **not** valid on the target database, because the target assigns new `seq` values.
- **API keys:** API keys are never dumped. `nostro load` prints how many keys were left out; issue new keys on the target with `nostro keys create`.
- **Ignored discovered accounts** keep their account but not the time they were dropped: the target records the load time.
- **Version 1 dumps** still load. Version 2 added `discovery_rule`, `ignored_discovered_account`, `wallet_limit`, `claimable_balance` and `movement_confirmation`; a version 1 dump never carried them, so after loading one the tenant has no discovery rules, ignored accounts, wallet limits, claimable balances or confirmations. Set them again on the target if the source had any. `nostro load` says so on stderr when it loads a version 1 dump, and `loadTenant()` returns the dump's `version` in its summary. An older nostro refuses a version 2 dump as newer than it supports.
