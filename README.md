# iCloud Mail MCP server (read-only)

A small remote MCP server that lets Claude read your iCloud Mail. It talks to iCloud over IMAP with an Apple app-specific password that only your host knows, and it protects itself with its own OAuth sign-in, so Claude can add it as a custom connector.

## What it can do

Three tools, all read-only:

| Tool | What it does |
| - | - |
| `list_folders` | Lists folders (Inbox, Sent Messages, Archive, your own folders) with message and unread counts |
| `search_messages` | Searches one folder by sender, recipient, subject, text and date range, or unread only. Returns the newest matches first, up to 50 |
| `get_message` | Reads one message: headers, the text body (HTML turned into plain text) and the names, types and sizes of attachments |

What it can't do: send, reply, delete, move, flag or mark anything. Every folder is opened with IMAP `EXAMINE` (read-only), so reading a message doesn't even mark it as read. Attachment contents are never downloaded, and each body is capped at 2 MB from the server and 100,000 characters back to Claude.

Every result that holds message text starts with a line telling the model the text was written by the sender, as a guard against instructions hidden inside emails.

## Built-in limits

- **Write guard:** every IMAP connection gets a guard on ImapFlow's internal `exec()`, the one place every IMAP command enters the send queue. Only read and session commands pass (`CAPABILITY`, `LOGIN`, `LIST`, `STATUS`, `EXAMINE`, `SEARCH`, `FETCH`, `NOOP`, `LOGOUT` and a few more). `SELECT`, `STORE`, `COPY`, `MOVE`, `EXPUNGE`, `APPEND`, `CREATE`, `DELETE`, `RENAME`, `SUBSCRIBE` and anything else throw `ReadOnlyViolation` before a byte reaches the socket. The mail code only ever sees a narrow read-only view of the client, and the server refuses to start if a self-check finds the guard not working.
- **Rate limit:** each signed-in OAuth client may make `MCP_RATE_LIMIT_PER_MINUTE` requests to `/mcp` a minute (default 60). Past that it gets a `429` with a JSON-RPC error body.
- **Connection cap:** at most `IMAP_MAX_CONNECTIONS` IMAP connections are open at once (default 3). Further requests queue, and one that waits more than 30 seconds gets the tool error "Too many mail requests at once".
- **Error redaction:** tool errors are fixed messages per kind of failure (sign-in refused, timeout, unreachable, TLS, other). They never repeat the IMAP server's text or a credential. Logs hold only the category and the error code.
- **Token budget:** `npm run budget` fails if a tool description is over 80 tokens or the tool list plus server instructions is over 1,000 tokens (estimated as characters / 3.5, rounded up). `npm run build` runs it first, and a test runs the same check.

## How sign-in works

Claude's custom connectors accept either no authentication or OAuth. A server with no authentication would let anyone who learns its URL read your mail, so this one is its own small OAuth 2.1 authorization server, for one person:

1. Claude calls `/mcp`, gets a `401` that points at the OAuth metadata, and registers itself with Dynamic Client Registration.
2. Claude opens this server's sign-in page in your browser. You type your **owner passphrase** (a long random string you chose, not your Apple password).
3. The server sends you back to Claude with a one-time code. Claude swaps it, with PKCE, for a 1-hour access token and a 30-day refresh token.

Safeguards:

- **Fixed callback:** only Claude's callback (`https://claude.ai/api/mcp/auth_callback`) can be registered, so a code can't be sent anywhere else.
- **Guessing limit:** after 5 wrong passphrases from one address in 15 minutes, or 30 overall in an hour, the sign-in page refuses further tries for a while.
- **Single-use codes and tokens:** codes work once, and each refresh token works once (rotation).
- **Clickjacking protection:** the sign-in page can't be framed by another site.
- **One-step sign-out:** nothing is stored on disk. Codes, tokens and client registrations are signed with `TOKEN_SIGNING_KEY`, so changing that secret signs every client out at once.

Trade-offs to know:

- **Single machine:** the used-code list, the refresh-token rotation list and the guessing counters live in memory. Run one machine. After a restart, a refresh token that was already used could be used once more until it expires.
- **Your passphrase is the lock:** anyone who has both the URL and your owner passphrase can connect. Keep the passphrase in a password manager.
- **Your Apple credential is on the host:** the app-specific password sits in your host's secret store. It can read and change mail if someone takes over the host, even though this code never does. You can revoke it at any time at account.apple.com.

## Where to host it

It needs a host that can open outbound TLS connections to `imap.mail.me.com:993` and serve HTTPS.

- **Fly.io (recommended):** runs the Dockerfile as is, gives you an `https://<app>.fly.dev` address, and stops the machine when idle. The steps below use it.
- **Render, Railway or a small VPS:** any of these works with the same Dockerfile. Avoid a free tier that sleeps for long periods: Claude waits only about 10 seconds for the OAuth endpoints, so a slow cold start can make connecting fail.
- **Cloudflare Workers (not used):** Workers can open TCP sockets with `connect()`, but the IMAP library here (ImapFlow) is built on Node's `net` and `tls` modules, and this code hasn't been tried on Workers. Running there would need a different IMAP client.

## Deploy on Fly.io, step by step

You'll need the Fly CLI (`flyctl`) and a Fly.io account.

### 1. Create an app-specific password at Apple

1. Two-factor authentication must be on for your Apple Account.
2. Sign in at account.apple.com and open **Sign-In and Security**, then **App-Specific Passwords**.
3. Choose **Generate an app-specific password**, name it something like `Claude mail server`, and copy the password it shows (four groups of letters).

Your IMAP username is usually the part of your iCloud address before the `@` (for `johnappleseed@icloud.com`, it's `johnappleseed`). If sign-in fails with that, use the full address.

### 2. Create the Fly app

From this folder:

```sh
fly launch --copy-config --no-deploy --name <pick-a-name>
```

Your server's address will be `https://<pick-a-name>.fly.dev`.

### 3. Set the secrets

Type the Apple password only into your own terminal. `read -s` keeps it out of your shell history and off the screen.

```sh
read -s APPLE_APP_PW   # paste the app-specific password, then press Enter
OWNER_PW=$(openssl rand -base64 24)
echo "Save this owner passphrase in your password manager: $OWNER_PW"

fly secrets set \
  PUBLIC_URL="https://<pick-a-name>.fly.dev" \
  ICLOUD_USERNAME="<your-icloud-username>" \
  ICLOUD_APP_PASSWORD="$APPLE_APP_PW" \
  OWNER_PASSWORD="$OWNER_PW" \
  TOKEN_SIGNING_KEY="$(openssl rand -base64 48)"

unset APPLE_APP_PW OWNER_PW
```

### 4. Deploy one machine

```sh
fly deploy --ha=false
```

Check that it's up:

```sh
curl https://<pick-a-name>.fly.dev/healthz        # {"ok":true}
curl -i -X POST https://<pick-a-name>.fly.dev/mcp  # 401 with a WWW-Authenticate header
```

### 5. Add it to Claude

1. In Claude, open **Settings > Connectors** (in some apps this is **Settings > Plugins** or **Connections**), then choose **Add custom connector**.
2. Name: `iCloud Mail`. URL: `https://<pick-a-name>.fly.dev/mcp` (include `/mcp`).
3. Leave the OAuth client ID and secret under Advanced settings empty. Claude registers itself.
4. Choose **Connect**. A page from your server asks for the owner passphrase. Type it and choose **Allow**.
5. Ask Claude something like "What's the newest mail in my iCloud inbox?" to check it works.

### Deploy from GitHub

`.github/workflows/ci-deploy.yml` runs the tests (with GreenMail), the type check and the build on every push and pull request. On a push to `main`, it deploys to Fly only after the tests pass. Until the Fly token secret exists, it skips the deploy and leaves a notice on the run.

One-time step, from this folder:

```sh
fly tokens create deploy -x 999999h
```

Copy the whole output, including the `FlyV1 ` prefix. On GitHub, open **Settings > Secrets and variables > Actions** and add it as a repository secret named `FLY_API_TOKEN`.

The Apple password and the other app secrets stay in Fly (`fly secrets set`), never in GitHub.

### Signing out, or if something leaks

- **Sign Claude out:** run `fly secrets set TOKEN_SIGNING_KEY="$(openssl rand -base64 48)"`, then connect again.
- **Cut off mail access:** remove the app-specific password at account.apple.com, under App-Specific Passwords.
- **Passphrase leaked:** set a new `OWNER_PASSWORD` and a new `TOKEN_SIGNING_KEY`.

## Settings

| Variable | Required | Meaning |
| - | - | - |
| `PUBLIC_URL` | yes | Public `https://` address of the server, no trailing slash |
| `ICLOUD_USERNAME` | yes | iCloud IMAP username |
| `ICLOUD_APP_PASSWORD` | yes | Apple app-specific password |
| `OWNER_PASSWORD` | yes | Passphrase for the sign-in page, 16+ characters |
| `TOKEN_SIGNING_KEY` | yes | Secret that signs codes and tokens, 32+ characters |
| `EXTRA_REDIRECT_URIS` | no | Comma-separated extra OAuth callbacks. To connect from Claude Code too, set `http://localhost/callback,http://127.0.0.1/callback` (any port is accepted on loopback) |
| `ACCESS_TOKEN_TTL_SECONDS` | no | Default 3600 |
| `REFRESH_TOKEN_TTL_SECONDS` | no | Default 2592000 (30 days) |
| `TRUST_PROXY_HOPS` | no | Proxies in front of the app, for the guessing limit's per-address count. Default 1 (right for Fly.io and Render) |
| `IMAP_HOST`, `IMAP_PORT`, `IMAP_SECURE` | no | Defaults `imap.mail.me.com`, `993`, `true`. Plain IMAP is allowed only for a server on localhost, for tests |
| `MCP_RATE_LIMIT_PER_MINUTE` | no | Requests a minute to `/mcp` per OAuth client. Default 60 |
| `IMAP_MAX_CONNECTIONS` | no | Most IMAP connections open at once; more requests queue for up to 30 seconds. Default 3 |
| `PORT` | no | Listening port, default 8080 |

## Running the tests

The tests use a real local IMAP server, [GreenMail](https://greenmail-mail-test.github.io/greenmail/), which needs Java:

```sh
curl -LO https://repo1.maven.org/maven2/com/icegreen/greenmail-standalone/2.1.18/greenmail-standalone-2.1.18.jar
java -Dgreenmail.setup.test.imap -Dgreenmail.users=alex:testpass@example.com -Dgreenmail.hostname=127.0.0.1 \
  -jar greenmail-standalone-2.1.18.jar &

npm ci
npm test
```

There are 133 tests:

- **HTML to text:** conversion, including hostile input that must finish fast.
- **Settings:** checks that refuse unsafe values.
- **Mail tools against GreenMail:** folders and counts, every search filter, multipart and HTML-only messages, legacy character sets, attachment listing, truncation, clear errors, and a check that reading leaves a message unread.
- **Write guard against GreenMail:** a read-write `mailboxOpen`, `messageFlagsAdd`, `messageDelete`, `messageMove`, `append`, `mailboxCreate` and `mailboxDelete` each throw `ReadOnlyViolation`, and the mailbox is unchanged afterwards.
- **Full OAuth flow, the way Claude runs it:** `401` discovery, both metadata documents, registration (including refused callbacks and tampered client ids), the sign-in page and its headers, wrong passphrase, PKCE, single-use codes, refresh rotation, cross-client refresh, forged tokens and the guessing limit.
- **Real MCP calls:** the SDK client calls all three tools over Streamable HTTP.
- **Limits:** the per-client rate limit, the connection cap and its queue timeout, error redaction with a planted secret, and the token budget.

`npm test` also measures coverage and fails below 95% of statements, lines and functions, or 90% of branches.

`npm run test:mutation` runs [Stryker](https://stryker-mutator.io/) mutation testing over `src/` (GreenMail must be running). It fails below a 75% mutation score; 80% and 90% are the low and high marks. The report is in `reports/mutation/`.

`npm run build` compiles to `dist/`. `npm start` runs it.

## Layout

```
src/config.ts      environment settings and safety checks
src/mail.ts        IMAP reading (read-only)
src/readOnlyImap.ts IMAP write guard and read-only client view
src/semaphore.ts   cap on open IMAP connections
src/htmlToText.ts  linear-time HTML to text
src/auth.ts        single-user OAuth 2.1 server (DCR, PKCE, consent page, signed tokens)
src/mcp.ts         the three MCP tools
src/app.ts         Express app: OAuth routes, bearer check, stateless Streamable HTTP at /mcp
src/index.ts       entry point
scripts/token-budget.ts  token budget gate
test/              unit, IMAP and end-to-end tests
Dockerfile, fly.toml
```
