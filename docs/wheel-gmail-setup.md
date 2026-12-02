# Wheel Gmail setup

Use the Hyper Timer Neon project for the database and API. Google Cloud hosts the OAuth client and Gmail push topic. The web app calls the Neon API with an existing Hyper Timer session. Only the Owner and Beta Tester roles can authorize Gmail.

1. Follow the [RestDB cutover](restdb-cutover.md) to reconcile the final private export before activating production. Apply the additive SQL in `backend/schema.sql` to the selected Neon branch before deploying the new backend.
2. Enable Gmail API and Pub/Sub API in the same Google Cloud project. Create a web application OAuth client and add the exact Neon Function URL ending in `/api/wheel/callback` as a redirect URI. Configure the `gmail.metadata` scope, OAuth consent, and appropriate test users or verification. Google restricts this scope.
3. Set the server's `WHEEL_GOOGLE_CLIENT_ID`, `WHEEL_GOOGLE_CLIENT_SECRET`, and `WHEEL_GOOGLE_REDIRECT_URI`. Supply a stable 32-byte base64 `WHEEL_GMAIL_KEY` for encryption at rest. Set these secrets only on the backend. Rotating the encryption key requires reconnecting Gmail unless existing ciphertext is migrated.
4. Create a Pub/Sub topic and grant Gmail's `gmail-api-push@system.gserviceaccount.com` publisher access. Configure an authenticated push subscription to the Neon Function's `/api/wheel/push` endpoint. Set `WHEEL_GMAIL_TOPIC` to the complete topic name, `WHEEL_PUBSUB_AUDIENCE` to the token audience, and `WHEEL_PUBSUB_SERVICE_ACCOUNT` to the designated push identity.
5. Add a periodic HTTPS POST to `/api/wheel/renew` from a trusted scheduler with `Authorization: Bearer <WHEEL_RENEWAL_KEY>`. Store that randomly generated key as a server secret. Gmail watches expire and must be renewed.
6. Sign in with a synthetic Beta Tester account and create a custom Gmail test label. Verify connection, label selection, a red spin, and a real matching email triggering green. Verify that a disconnected or unauthorized browser cannot read label metadata.

Use **Connect Gmail**, then **Refresh labels** if the consent tab is still open. **Test rule** displays up to eight recent matches with sender, subject and date. Hyper Timer requests Gmail metadata only. It stores encrypted refresh credentials and caches receipt timestamps, and requests no message bodies or attachments.

Pub/Sub signals invalidate the cached mailbox result. Scheduled spins fetch the current matching state, and a short fallback cache lifetime handles delayed or dropped notifications. Missed spins are reconstructed using message receipt times and the latest label state once the browser returns. A label added or removed while the browser is closed may affect that reconstruction.

References

- [Gmail push notification setup](https://developers.google.com/workspace/gmail/api/guides/push)
- [Gmail OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- [Authenticated Pub/Sub push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions)
