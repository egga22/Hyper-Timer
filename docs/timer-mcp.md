# Hyper-Timer for agents

Any signed-in Hyper-Timer account can connect an agent to its own cloud timer board. In Hyper-Timer, open **Settings → Agent connections** and create a key for each client. Choose **View timers and templates** for a read-only client or **Manage timers and templates** for a client that will make changes. Copy the key when it appears. Keys expire after 90 days and can be revoked from the same section.

Use the MCP server URL shown in Settings. Choose Streamable HTTP in the client and supply the key as an `Authorization: Bearer` credential through its secret settings. Treat the key like a password.

| Tool | What it does |
| --- | --- |
| `list_timers` | Lists timers, with optional pagination. |
| `get_timer` | Reads a timer and its current board revision. For Wheel, it includes the forecast and schedule. |
| `create_timer` | Starts a duration, deadline, Smart, or Chance timer. Generate a UUID for `requestId` and reuse it when retrying the same creation. |
| `update_timer` | Changes timing and editor settings. Replacing the Chance configuration starts a new monitoring schedule. |
| `delete_timer` | Permanently deletes the specified timer at the supplied revision. |
| `list_templates`, `get_template` | Browse cloud-synced templates. |
| `create_template`, `save_timer_template` | Create a reusable configuration or save one from an existing timer. |
| `update_template`, `move_template`, `delete_template` | Edit, reorder, or delete cloud-synced templates. |
| `update_wheel_forecast` | Updates the future rates of an existing Wheel timer while keeping its schedule, fixed wheel stack, and confirmation rules. |

For Smart creation, pass `smart: { marketUrl }` with a Manifold date-market API URL on `https://api.manifold.markets`. The server derives the initial deadline from the market probabilities. Hyper-Timer refreshes the deadline through its existing Smart timer flow.

For Chance creation, pass `chance: { cutoff, intervalSeconds, confirmation }`. The cutoff is an ISO timestamp. Use `confirmation: { source: "rss", url, title? }` for a public HTTPS feed or `confirmation: { source: "gmail", label }` with a custom label ID on a connected Gmail account. Gmail creation requires the existing Gmail Wheel access. An optional `chance.forecast` supplies the same version 1 rate model as the forecast update tool. Chance timers appear as Wheel timers on the board.

Pass `settings` to create or edit animation, formatting, fullscreen, looping, and alert options. Deadline and Smart timers accept `start: { at }` or `start: { percentElapsed }`. Chance timers accept weekly rules, a UTC offset in minutes, custom colors and wedge sizes, spin animation and countdown settings, and additional RSS feeds and filters.

Signed-in templates sync with the account. Use **Sync copy** in the template library to copy a device-local template into the account. Use `templateId` on `create_timer` to create a timer from a full template, with explicit inputs overriding saved defaults. Partial templates use selected editor fields. Supply any missing timing settings, and provide `templateOffsetMinutes` when using saved local dates. Gmail and RSS AI criteria can be set through MCP. Gmail authorization, message ratings, and AI credentials are managed in Hyper-Timer.

Provide dates with `Z` or an explicit UTC offset. Updates require the revision from a recent read. If the board has changed, read the timer again and reconsider the update against the current values before retrying. Open cloud-synced Hyper-Timer boards check for cloud changes about every 30 seconds while online. You can also use **Sync Now**.

## Updating a Wheel forecast from new evidence

Wheel tools are available to signed-in accounts. Gmail confirmation requires Owner or Beta Tester access. RSS confirmation is available to all signed-in accounts.

1. Set up the Wheel timer and its Gmail or RSS confirmation source in Hyper-Timer.
2. Give an agent the timer ID and the evidence it should use. It can read the existing model, revise the estimated conditional arrival rates using the [Wheel forecast format](wheel-forecast.md), and call `update_wheel_forecast` with the new model and current revision.
3. Start the submitted model at or before the current server time. Hyper-Timer retains the earlier rates and applies the new rates from the time of the update. If the new rates would not fit the existing wheel count and minimum wedges, adjust the model or edit the Wheel settings in Hyper-Timer.

The tool changes the forecast only. Gmail or RSS still determines whether the event is confirmed. To keep updating the forecast as evidence comes in, use a scheduler or agent that can run independently and access those sources. Connecting the server does not schedule a workflow.

## Optional private ChatGPT plugin

The same server can be connected as a custom MCP server in an eligible ChatGPT workspace. The [ChatGPT custom MCP guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) describes workspace controls and which plans support write tools. A private connection uses OAuth. Publishing to a public directory is separate.

1. Apply the additive `timer_mcp_keys` and `timer_mcp_oauth_grants` schema in `backend/schema.sql` before deploying the backend. Set `MCP_ENABLED=false` to disable the integration on a deployment.
2. Add a custom MCP server in ChatGPT using the hosted HTTPS `/mcp` URL. Choose OAuth and Client ID Metadata Document (CIMD) registration. Hyper-Timer accepts ChatGPT’s published client identity and stable callback and requires PKCE. [OpenAI authentication guide](https://developers.openai.com/plugins/build/auth)
3. On the Hyper-Timer consent page, enter your own Hyper-Timer connection key with the requested timer permissions. Revoke that key to disconnect the plugin and its OAuth tokens.
