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

## Gmail AI decisions

Apply the additive schema before deploying the backend. Add Gmail read-only access (`gmail.readonly`) to the existing Google OAuth consent configuration. Existing label-only timers can continue to use their current Gmail consent.

In a Wheel timer’s End trigger section, select a Gmail label, open **Gmail AI decisions**, and enable message access. Set the model and criteria, enter your timer’s OpenAI API key, and save. Reopen the timer and use **Load emails to rate**. **Older emails** can browse earlier messages with the selected label. Rate both qualifying and uninteresting examples. **Test decision** predicts the selected email without counting its own rating as an example. Testing does not resolve the timer.

Each timer’s key is encrypted in Neon. The encryption key is derived from the server-only Gmail encryption secret using a separate context, and the ciphertext is authenticated against the account and timer IDs. Enter a new key and save to replace it. Use **Forget this timer’s key** to delete it. Disconnecting Gmail removes saved keys and ratings. Ratings are stored separately for each timer, Gmail account, and label. Relabeling an example as Interesting or Not Interesting reuses its embedding when the redacted text is identical.

At each check, the backend uses the first 50 rated examples as a stable set and adds up to 50 similar examples by cosine similarity. It sends the examples and new candidate to OpenAI’s Responses API for a structured decision. It uses plain text when available, falls back to Gmail’s snippet, and does not download attachments. It strips common sensitive patterns before embedding or classification. A missing key, unavailable model, or failed request pauses confirmation until a later successful check.


Configure a Neon schedule trigger every minute for the Hyper-Timer function, targeting `/api/wheel/background/<token>`. Set the same randomly generated token as the function’s `WHEEL_BACKGROUND_TOKEN`. The worker checks eligible cloud-synced timers about every two minutes and stores the receipt time of an approved message. The browser uses that timestamp for Wheel playback when reopened. Keep the schedule path private.
