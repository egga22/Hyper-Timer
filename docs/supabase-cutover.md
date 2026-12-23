# Hyper Timer database cutover

This is a staged PostgreSQL move. Keep Better Auth and the existing API origin. Do not redirect browsers to the Supabase Data API. The scripts never deploy the API or alter Neon.

## Preconditions

1. Restore read access to the production Neon branch. Confirm its identity and inventory all application schemas, large objects and extensions. The copier covers ordinary tables in public only. Stop for any application data outside those tables. Check available destination space, including indexes. The old RestDB exports cannot replace a current backup.
2. Use a fresh, dedicated Supabase project. [Disable the Data API](https://supabase.com/docs/guides/api/securing-your-api) and keep hyper_timer outside exposed schemas. Create a private hyper_timer schema owned by a dedicated migration role. Revoke schema access from PUBLIC, anon and authenticated. Use a separate runtime role with only schema usage and table DML. Set both roles' default search_path to hyper_timer and confirm current_schema() on fresh connections. Never use postgres as the runtime role.
3. Use direct or session-mode PostgreSQL connections with verified TLS. Keep URLs and keys in private server configuration. Initialize only the empty target using the migration role as DATABASE_URL and npm run backend:init with the existing auth configuration. Check that all tables landed in hyper_timer. Compare constraints, indexes and defaults to production and reconcile any schema drift before copying.
4. Freeze all writes including auth, old clients, integrations and scheduled jobs. Confirm no writers remain. Take a full, access-restricted PostgreSQL 18 pg_dump custom archive from the direct source, record its checksum, and test restoring it in isolation. Keep an encrypted backup separate from the checkout. Never commit exports or credentials.

## Transfer and verify

Supply NEON_SOURCE_URL for the read-only production connection and SUPABASE_TARGET_URL for the isolated migration role. Run these from the repository root.

```sh
node backend/copy-supabase.mjs
node backend/verify-supabase.mjs
```

The copier checks column names, types, nullability and every row, including auth records, encrypted Gmail data, preferences and grants. It refuses a populated target and rolls back mismatches. Recheck independently after commit while writes remain frozen. Never clear a failed destination automatically. A lost connection during commit requires checking both databases before retrying.

## Activation and rollback

Preserve BETTER_AUTH_SECRET, WHEEL_GMAIL_KEY and every existing integration secret. Verify the runtime role resolves only the intended tables and anonymous API clients cannot read them. Test the deployed backend privately with a synthetic account, including login, MFA, timer reads and edits, sync, OAuth, and scheduled checks. Keep the same public origin and verify the function host can reach Supabase independently of Neon database availability.

Switch the server's database connection only after verification. Check existing sessions and account isolation, then reopen writes and resume exactly one scheduler. Monitor errors and revisions. Retain the frozen Neon database. Before any new writes, rollback can restore the old connection. After any target writes, freeze both sides and reconcile new data before reverting. Never route users to a stale snapshot.
