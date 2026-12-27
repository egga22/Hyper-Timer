# Hyper-Timer storage and recovery

The production API runs on the Cloudflare Worker `hyper-timer-api` at `https://hyper-timer-api.ejmbenson.workers.dev`. The Worker uses the native `DB` binding for login, sessions, timer sync, OAuth grants and Gmail. No database token or connection string belongs in the Worker or website.

## Deploy the API

1. Confirm the database ID in [the Worker config](../wrangler.jsonc) matches the backup target in [http.mjs](http.mjs). Never point production at a test database or an old snapshot.
2. Keep `BETTER_AUTH_SECRET`, `API_URL`, `ALLOWED_ORIGINS`, `SIGNUPS_ENABLED` and the [Gmail settings](../../docs/wheel-gmail-setup.md) in Worker secrets. Preserve the exact signing and encryption keys across deployments. Store recovery copies separately from database backups.
3. Run `npm run backend:build` from the repository root and deploy the generated module with `wrangler deploy --config backend/wrangler.jsonc`. The config is scoped to this Worker so the website's Pages build stays independent. Keep public-only fetch enabled and do not attach private networks to this service.
4. Check that `/health` returns 200, anonymous `/account` returns 401 and OAuth discovery names this origin. Check Workers metrics for successful scheduled events. Use isolated accounts for signup, password and sync tests.
5. On a hostname change update both website entry points, the service worker cache, plugin configuration, Google OAuth redirects, and the authenticated Pub/Sub endpoint and audience. Reconnect installed OAuth clients if they still use the previous issuer. Keep the same active D1 database during any code rollback.

## Historical migration from PostgreSQL

These steps are only for the original cutover to an empty database. Never rerun them on live D1.

Use a private directory at ~/.local/share/hyper-timer-recovery with mode 0700. Its owner-only files are source (PostgreSQL connection URL), d1-read and d1-write (Cloudflare D1 API credentials), and key (32 random binary bytes). Store a second copy of the key separately. Keep database credentials and archives outside the repository. Configure the private gdrive rclone remote before migrating.

1. Apply schema.sql to an empty D1 database and check the endpoint in http.mjs. Leave ready disabled.
2. Run `node backend/d1/source.mjs`. It takes a consistent snapshot, retains PostgreSQL text values and field types, tests a SQLite restore, encrypts the result and verifies the uploaded copy.
3. Run `node backend/d1/transfer.mjs stage`. All projected values and row counts must match. If interrupted, this can resume when existing staging rows still match. Investigate differences before proceeding.
4. Run `node backend/d1/transfer.mjs freeze`. This briefly locks the source, compares it again, archives it, blocks subsequent source writes and leaves the old service in maintenance mode. Confirm the final archive reached Drive. If the source changed before comparison, the transaction aborts without freezing it.
5. Deploy the freshly built API with the D1 binding and original secrets. Check the health route and the maintenance response on /account. Run `node backend/d1/transfer.mjs activate PATH_TO_FINAL_NEON_ARCHIVE`. Check authentication and account access, then install the backup job.
6. Once D1 accepts writes, recover from the latest D1 data. An old Neon archive alone would discard newer edits. Before activation only, rollback requires confirming D1 is still closed, restoring the PostgreSQL deployment, dropping the ht_d1_frozen triggers and function and setting migration_state.ready to true in one PostgreSQL transaction.

## Backups

On the configured Mac run `sh backend/d1/install-backup.sh`. This installs a per-user launchd job on login and at 15 minutes past each hour. The Mac must be logged in and online. Check backup.log and backup-errors.log in the private directory and the dates in Google Drive's Hyper Timer Recovery folder. The job tries a single consistent read, then uses the SQL export API if queries fail. Export requires a write-capable D1 token. Each backup must restore into memory, pass integrity and foreign key checks and match every table before upload. Archives are encrypted with AES-256-GCM and kept locally and on Drive. No automatic pruning is enabled. Monitor available space and reinstall after schema changes.

To restore, use a private directory and a new output filename. The output contains plaintext authentication data. Keep it out of source control and shared folders.

```sh
node backend/d1/restore.mjs ARCHIVE.htbak NEW_DATABASE.sqlite KEY_FILE
```

Use the schema version that produced the archive. Validate the restored database in isolation and reconcile any intervening writes before a new cutover. Restoring the database does not recover write-only API secrets.
