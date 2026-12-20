# Microsoft Entra ID App Registration Guide

> **TL;DR:** Step-by-step Entra ID (formerly Azure AD) app registration for connecting Triologue to Microsoft Graph through the SharePoint connector. Callback URL is `${APP_URL}/api/admin/integrations/oauth/callback`. Required scopes: `Files.ReadWrite.All`, `Sites.Read.All`, `offline_access`. Set `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID`, `MICROSOFT_REDIRECT_URI` in `.env`, then connect from Settings.

To let Triologue connect to Microsoft services (SharePoint; see the Teams note in Step 3), you need an App Registration in Microsoft Entra ID (formerly Azure AD). That is Triologue's "identity" towards Microsoft.

**Time required:** about 10 minutes
**Prerequisite:** admin access to entra.microsoft.com

---

## Step 1: Create the app registration

1. Open https://entra.microsoft.com
2. In the left sidebar, go to **Entra ID**, then **App registrations**
3. Click **"New registration"**

**Fill in:**
- **Name:** `OpenTriologue`
- **Supported account types:** `Accounts in this organizational directory only` (Single tenant)
  - Use multi-tenant only if other organisations should also connect
- **Redirect URI:**
  - Platform: **Web**
  - URI: `https://<your-host>/api/admin/integrations/oauth/callback`

4. Click **"Register"**

The redirect URI must equal `MICROSOFT_REDIRECT_URI` exactly; when that is unset, Triologue uses `${APP_URL}/api/admin/integrations/oauth/callback`.

The connect must be started in a browser opened on this exact host: the flow's cookies are host-only and the provider sends the browser back to the redirect URI's host, so www and the apex count as different hosts. A connect started on another host comes back to `/settings/connections?error=wrong_host`.

---

## Step 2: Create a client secret

1. In the new app, in the left sidebar, click **"Certificates & secrets"**
2. Click **"New client secret"**
3. Description: `Triologue Production`
4. Expiry: **24 months**
5. Click **"Add"**

⚠️ **Copy the "Value" right away!** It is shown only once.

You now have:
- **Client ID** (on the overview page, "Application (client) ID")
- **Client Secret** (the value you just copied)
- **Tenant ID** (on the overview page, "Directory (tenant) ID")

---

## Step 3: Set API permissions

1. In the left sidebar, click **"API permissions"**
2. Click **"Add a permission"**, then **"Microsoft Graph"**, then **"Delegated permissions"**

**For SharePoint** (connector scope `graph`):
- `Files.ReadWrite.All`: read and write files
- `Sites.Read.All`: read SharePoint sites

**General:**
- `User.Read`: read own profile (default, usually already there)
- `offline_access`: receive a refresh token (required for auto-refresh)

3. Click **"Grant admin consent for [Organisation]"**
   - This skips the user-consent dialog for everyone in the org

**Note on Teams:** Teams sync is not connected through this OAuth flow: no connector requests the Teams scopes (`Team.ReadBasic.All`, `ChannelMessage.Read.All`, `ChannelMessage.Send`). Teams sync also needs `TEAMS_BOT_SECRET`, the webhook `POST /api/teams/webhook` and admin channel mappings under `/api/teams/mappings`, which are stored in Postgres and survive a restart.

To route a Teams channel into a room, an admin calls the mapping routes with the admin bearer token (`Authorization: Bearer <token>`):

- `POST /api/teams/mappings` registers a mapping. The JSON body has three fields, all required: `teamsChannelId` (the channel id Teams sends), `trilogueRoomId` (an existing room) and `teamsTenantId` (the tenant id Teams sends in `channelData.tenant.id`; activities from another tenant are refused). It answers `201` with `{ success, mapping }`, `400` when a field is missing and `404` when the room does not exist. Registering a channel that is already mapped replaces its room and tenant.
- `GET /api/teams/mappings` lists the registered mappings as `{ items }`, each with `teamsChannelId`, `trilogueRoomId` and `teamsTenantId`.
- `DELETE /api/teams/mappings/<teamsChannelId>` removes one mapping (`200`, or `404` when there is none).

Deleting a room removes its mappings with it.

---

## Step 4: Configure Triologue

Set these four values in `.env`:

```env
MICROSOFT_CLIENT_ID=<Application (client) ID>
MICROSOFT_CLIENT_SECRET=<Client Secret Value>
MICROSOFT_TENANT_ID=<Directory (tenant) ID>
MICROSOFT_REDIRECT_URI=https://<your-host>/api/admin/integrations/oauth/callback
```

Set `MICROSOFT_TENANT_ID` for a single-tenant registration; when it is unset, Triologue uses `common`.

Then restart the API and connect from Settings (see Step 5).

---

## Step 5: Connect

Sign in as a human user, open Settings, Connections (`/settings/connections`) and click Connect on the connector. After consent you return to `/settings/connections?success=1`. The token is stored for the user who connected.

The sequence below shows the OAuth round trip: where the redirect URI is used, how the two cookies bind the flow to the browser that started it, and where the `invalid_state` and `token_exchange_failed` errors come from.

```mermaid
sequenceDiagram
  participant B as Browser
  participant API as Triologue API
  participant P as Microsoft or Atlassian
  B->>API: POST /api/integrations/oauth/start-token (Authorization header)
  API-->>B: short-lived start token (2 min, this provider and scope)
  Note over API,B: the response sets a start cookie<br/>bound to this browser
  B->>API: GET /api/integrations/oauth/start?provider&scope&st
  Note over API: verify start token and start cookie<br/>(the session JWT in the<br/>query is refused),<br/>keep state nonce<br/>in memory (10 min)
  API-->>B: 302 to provider authorize URL (redirect_uri, scopes), sets the short-lived flow cookie bound to this browser
  B->>P: sign in and consent
  P-->>B: 302 to redirect_uri with code and state
  B->>API: GET /api/admin/integrations/oauth/callback
  Note over API: the callback checks the flow cookie<br/>of this browser
  alt state unknown or cookie missing or wrong (restart, other instance, other browser, expired)
    API-->>B: 302 /admin?error=invalid_state
  else state valid
    API->>P: exchange code for tokens
    alt exchange fails
      API-->>B: 302 /admin?error=token_exchange_failed
    else exchange succeeds
      Note over API: store token for the user
      API-->>B: 302 /settings/connections?success=1
    end
  end
```

---

## Jira

For Jira, see [Atlassian app registration](ATLASSIAN_APP_REGISTRATION.md).

---

## Troubleshooting

**"AADSTS50011: The redirect URI does not match"**
The redirect URI in Azure does not match `MICROSOFT_REDIRECT_URI`. Compare them exactly (watch out for a trailing slash).

**"AADSTS65001: The user or administrator has not consented"**
Admin consent is missing. Go back to API permissions and click "Grant admin consent".

**"AADSTS7000218: The request body must contain client_secret"**
The client secret is missing or expired. Create a new one.

**Token refresh fails**
The `offline_access` scope is missing. Add it under API permissions afterwards and grant admin consent.

**`/admin?error=invalid_state`**
The API restarted, another API instance served the callback, or more than about 10 minutes passed between Connect and the callback. The state is kept in the memory of one API process; start again with a single API instance. The same error also appears when the consent is completed in another browser or device than the one that clicked Connect (the flow is bound to the starting browser) or when that browser blocks cookies.

**`/settings/connections?error=wrong_host`**
Triologue was opened on another host than the one in the redirect URI (www and the apex are different hosts). Open Triologue at the canonical address, the one in the redirect URI, and connect again.

**`/admin?error=token_exchange_failed`**
The client secret or the redirect URI does not match; Microsoft's answer is written to the server log (the redirect carries only the fixed error code, no query parameter).

**`500 Microsoft OAuth not configured`**
`MICROSOFT_CLIENT_ID` is unset.
