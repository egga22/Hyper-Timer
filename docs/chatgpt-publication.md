# Hyper-Timer plugin publication

The package under `chatgpt-plugin/` is a public submission draft. It includes two manifests, the listing icon, and the review scenarios. Create a ZIP with `plugin.json`, `mcp.json`, and `assets/` at the archive root.

Upload the ZIP through the [OpenAI Platform Plugins portal](https://platform.openai.com/plugins) from the organization that will publish Hyper-Timer. The directory displays the publisher name from the verified developer identity. Confirm the public support URL and add the published privacy policy and terms URLs to `extensions.com.openai.interface` in `plugin.json` before submitting.

Use the OAuth client ID in `mcp.json` for `MCP_OAUTH_CLIENT_ID`. Configure `MCP_OAUTH_CLIENT_SECRET` on the server and in the portal, and set `MCP_OAUTH_REDIRECT_URI` to the exact callback assigned by OpenAI. Keep the client secret out of the ZIP. Set `OPENAI_APPS_CHALLENGE` to the exact domain-verification token shown by the portal. The backend serves it as plain text at `/.well-known/openai-apps-challenge`.

Use a dedicated Hyper-Timer test account with sample data for the tool scan and review. Run the package's five positive cases and three negative cases from ChatGPT, then provide the walkthrough recording URL, release notes, and reviewer access through the portal. After OpenAI approves the submission, publish the approved version to make it searchable. [OpenAI submission guide](https://developers.openai.com/plugins/deploy/submission)
