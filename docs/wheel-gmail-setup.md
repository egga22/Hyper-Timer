# Wheel Gmail setup

The Hyper-Timer API runs on Cloudflare Workers and uses [D1](../backend/d1/README.md). Google Cloud hosts the OAuth client and Gmail push topic. Only the Owner and Beta Tester roles can authorize Gmail.

1. Verify that the Worker has the correct D1 binding and the tables in `backend/d1/schema.sql`. Never run initialization against a live database.
2. Enable Gmail API and Pub/Sub API in the same Google Cloud project. On the web application OAuth client, register `https://hyper-timer-api.ejmbenson.workers.dev/api/wheel/callback`. Configure the restricted `gmail.metadata` scope, consent and appropriate test users or verification.
3. Set the Worker's `WHEEL_GOOGLE_CLIENT_ID`, `WHEEL_GOOGLE_CLIENT_SECRET` and `WHEEL_GOOGLE_REDIRECT_URI`. The redirect must exactly match step 2. Preserve the stable base64-encoded 32-byte `WHEEL_GMAIL_KEY` used to encrypt saved credentials. Rotating this key without a migration makes existing encrypted data unreadable.
4. Grant Gmail's `gmail-api-push@system.gserviceaccount.com` publisher access to the Pub/Sub topic. Set the authenticated push endpoint and its token audience to `https://hyper-timer-api.ejmbenson.workers.dev/api/wheel/push`. Keep messages wrapped. Set `WHEEL_GMAIL_TOPIC` to the full topic name, `WHEEL_PUBSUB_AUDIENCE` to the same audience and `WHEEL_PUBSUB_SERVICE_ACCOUNT` to the designated push identity.
5. The Worker runs every minute via its private scheduled handler. It checks due timers and renews watches with less than two days left once an hour. Monitor scheduled errors and investigate Google consent if renewal fails.
6. With a test Beta Tester account and test label, verify connection, label selection, a red spin and a matching message turning the spin green. Verify an unauthorized browser cannot read label metadata.

Use **Connect Gmail**, then **Refresh labels** if the consent tab is still open. **Test rule** displays up to eight recent matches with sender, subject and date. Hyper Timer requests Gmail metadata only. It stores encrypted refresh credentials and caches receipt timestamps, and requests no message bodies or attachments.

Pub/Sub signals invalidate the cached mailbox result. Scheduled spins fetch the current matching state, and a short fallback cache lifetime handles delayed or dropped notifications. Missed spins are reconstructed using message receipt times and the latest label state once the browser returns. A label added or removed while the browser is closed may affect that reconstruction.

References

- [Gmail push notification setup](https://developers.google.com/workspace/gmail/api/guides/push)
- [Gmail OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- [Authenticated Pub/Sub push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions)

## Gmail AI decisions

Apply the additive schema before deploying the backend. Add Gmail read-only access (`gmail.readonly`) to the existing Google OAuth consent configuration. Existing label-only timers can continue to use their current Gmail consent.

In a Wheel timer’s End trigger section, select a Gmail label, open **Gmail AI decisions**, and enable message access. Set the model and criteria, enter your timer’s OpenAI API key, and save. Reopen the timer and use **Load emails to rate**. **Older emails** can browse earlier messages with the selected label. Rate both qualifying and uninteresting examples. **Test decision** predicts the selected email without counting its own rating as an example. Testing does not resolve the timer.

Each timer’s key is encrypted in D1. The encryption key is derived from the server-only Gmail encryption secret using a separate context, and the ciphertext is authenticated against the account and timer IDs. Enter a new key and save to replace it. Use **Forget this timer’s key** to delete it. Disconnecting Gmail removes saved keys and ratings. Ratings are stored separately for each timer, Gmail account, and label. Relabeling an example as Interesting or Not Interesting reuses its embedding when the redacted text is identical.

At each check, the backend uses the first 50 rated examples as a stable set and adds up to 50 similar examples by cosine similarity. It sends the examples and new candidate to OpenAI’s Responses API for a structured decision. It uses plain text when available, falls back to Gmail’s snippet, and does not download attachments. It strips common sensitive patterns before embedding or classification. A missing key, unavailable model, or failed request pauses confirmation until a later successful check.

The scheduled job checks eligible cloud-synced timers about every two minutes and saves the receipt time of an approved message. Hyper Timer uses that timestamp for Wheel playback when reopened.
