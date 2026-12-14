<div align="center">

# Better Unraid MCP

**Monitor and manage your Unraid server in plain English, from your MCP client.**

[![npm version](https://img.shields.io/npm/v/better-unraid-mcp)](https://www.npmjs.com/package/better-unraid-mcp)
[![CI](https://github.com/mswdev/better-unraid-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mswdev/better-unraid-mcp/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fmswdev%2Fbetter-unraid-mcp%2Fbadges%2Fcoverage-summary.json&query=%24.total.lines.pct&suffix=%25&label=coverage&color=brightgreen)](https://github.com/mswdev/better-unraid-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24.11+](https://img.shields.io/badge/node-%3E%3D24.11-brightgreen)](https://nodejs.org)

[![MCP protocol 2026-07-28](https://img.shields.io/badge/MCP-2026--07--28-8b5cf6)](https://modelcontextprotocol.io)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.mswdev%2Fbetter--unraid--mcp-0ea5e9)](https://registry.modelcontextprotocol.io/v0.1/servers?search=better-unraid-mcp)
[![Docker](https://img.shields.io/badge/ghcr.io-better--unraid--mcp-2496ed?logo=docker&logoColor=white)](https://github.com/mswdev/better-unraid-mcp/pkgs/container/better-unraid-mcp)
[![Claude Desktop bundle](https://img.shields.io/badge/.mcpb-one--click%20install-d97706)](https://github.com/mswdev/better-unraid-mcp/releases/latest)

[Features](#features) · [Quick start](#quick-start) · [On your Unraid server](#run-it-on-your-unraid-server) · [Cloud clients](#connect-from-cloud-clients) · [Tools](#tools) · [MCP features](#mcp-features-beyond-tools) · [Configuration](#configuration) · [HTTP transport](#remote-http-transport) · [Security](#security) · [FAQ](#faq) · [Development](#development)

<img src="assets/demo.svg" alt="Better Unraid MCP in a Claude Code session: asking why the array is degraded, getting a health rollup, and a gated container restart" width="760">

</div>

Better Unraid MCP is an open-source Unraid MCP server. It connects [Model Context Protocol](https://modelcontextprotocol.io) clients such as Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity and Grok Build to the [Unraid](https://unraid.net) GraphQL API, so you can ask things like *"why is my array degraded?"*, *"tail the syslog"*, or *"restart the Plex container"*.

## Features

Ask a plain question and get a real answer from your server. "Why is my array degraded?" turns into calls to `array_status` and `disk_list`, and you find out which disk is unhappy and what SMART thinks of it without opening an SSH session or clicking through WebGUI tabs.

The 67 tools cover most of what you would normally do over SSH or in the WebGUI:

- Diagnose problems in one conversation: unread alerts, CPU and memory pressure, network errors, disk temperatures, SMART health
- Read any log on the server: list them all, tail the syslog, or page through the middle of a huge file
- Manage Docker: container status and logs, per-container resource usage, start and stop, image updates, port conflict detection, boot autostart order
- Control VMs through libvirt, from a graceful shutdown to a hard reset
- Run the array: start or stop it, manage parity checks, review parity history, check the mover
- Triage notifications: read, archive, and clear the alerts you have been putting off
- Watch the UPS during an outage: battery charge, runtime estimate, load
- Go past the API when you need to (optional, via SSH): read any file on the host, such as `/boot/logs/syslog-previous`, or run a confirmed one-off command
- Work with ZFS: pool health, datasets, snapshots (create, destroy, rollback), and ARC usage
- Reach the host when the API can't: processes, GPU metrics, disk spin, SMART deep reports, User Scripts, VM snapshots
- Manage the platform itself: API keys, native `.plg` plugin installs, mover control, reboot and shutdown
- Watch things live: WebSocket-fed resources for parity progress, Docker stats, system metrics (CPU, memory, network, temperature), UPS, array state, notifications, and log following (`unraid://live/*`, `unraid://logs/{path}`)
- Reach the rest of the API with raw `graphql_query` and a confirm-gated `graphql_mutation` while dedicated tools catch up

The tools are deliberately paranoid. A destructive tool refuses to run unless the request includes `confirm: true`, so a stray sentence in a chat can't stop your array. The operations that can really hurt (stopping the array, hard-killing a VM, rebooting the host) also need `acknowledge_risk: true`. If your client supports MCP elicitation, you get an interactive confirmation prompt instead. Every read-only tool except `apikey_list` works with a viewer-level API key (`graphql_query` returns only what that key may read), and `MCP_READ_ONLY=true` takes every state-changing tool out of the listing.

You can run it in one of two places. On your own computer, it starts with a single `npx` command and talks to Unraid's built-in GraphQL API with one API key, so you don't install anything on the Unraid server. Or [run it on your Unraid server](#run-it-on-your-unraid-server) as a container, which Unraid can start each time the array starts, and MCP clients on other computers can reach it over HTTP.

## Quick start

### 1. Create an Unraid API key

On your Unraid server (7.2 or newer), go to **Settings > Management Access > API Keys** and create a key. Or from the Unraid terminal:

```bash
unraid-api apikey --create
```

> [!IMPORTANT]
> The key controls your server, so treat it like a password and give it the least privilege you need. A viewer-level key is enough for every read-only tool except `apikey_list`, because the VIEWER role can't read API keys.

### 2. Add the server to your MCP client

Open the entry for your client. Its first part starts the server on your computer with `npx`, using the API key from step 1.

Its second part is for a server you [run on your Unraid server](#run-it-on-your-unraid-server): it connects to the server's HTTPS address, which [Connect from cloud clients](#connect-from-cloud-clients) sets up (`https://mcp.example.com/mcp` in the examples), and sends the [bearer token](#2-generate-a-bearer-token) in the header `Authorization: Bearer your-bearer-token`, with your token in place of `your-bearer-token`. The documentation of Claude Code, Codex, Gemini CLI, Antigravity and Grok Build doesn't say whether they send that header to a plain-http address on your LAN, such as `http://SERVER-IP:3737/mcp`, so no entry uses one.

<details open>
<summary><strong>Claude Code</strong></summary>

To start the server on your computer:

```bash
claude mcp add better-unraid \
  -e UNRAID_API_URL=https://tower.local/graphql \
  -e UNRAID_API_KEY=your-api-key \
  -- npx -y better-unraid-mcp@latest
```

To connect to a server on Unraid instead:

```bash
claude mcp add --transport http better-unraid https://mcp.example.com/mcp \
  --header "Authorization: Bearer your-bearer-token"
```

Both commands add the server to the project in the current folder only. To have it in every project, add `--scope user` straight after `claude mcp add`.

</details>

<details>
<summary><strong>Claude Desktop</strong></summary>

To start the server on your computer, go to **Settings > Developer** in Claude Desktop and click **Edit Config**. Add an entry to the `mcpServers` object in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "better-unraid": {
      "command": "npx",
      "args": ["-y", "better-unraid-mcp@latest"],
      "env": {
        "UNRAID_API_URL": "https://tower.local/graphql",
        "UNRAID_API_KEY": "your-api-key"
      }
    }
  }
}
```

Save the file and restart Claude Desktop.

To connect to a server on Unraid, add it as a custom connector instead. Claude Desktop reaches custom connectors from Anthropic's cloud, so the server needs a public HTTPS address: follow [Connect from cloud clients](#connect-from-cloud-clients).

</details>

<details>
<summary><strong>Codex</strong></summary>

OpenAI's [MCP page](https://learn.chatgpt.com/docs/extend/mcp) says the ChatGPT desktop app, the Codex CLI and the IDE extension share their MCP configuration, so you set the server up once for all three.

To start the server on your computer:

```bash
codex mcp add better-unraid \
  --env UNRAID_API_URL=https://tower.local/graphql \
  --env UNRAID_API_KEY=your-api-key \
  -- npx -y better-unraid-mcp@latest
```

Or add a server table to `~/.codex/config.toml`:

```toml
[mcp_servers.better-unraid]
command = "npx"
args = ["-y", "better-unraid-mcp@latest"]
env = { UNRAID_API_URL = "https://tower.local/graphql", UNRAID_API_KEY = "your-api-key" }
```

To connect to a server on Unraid, add this table to `~/.codex/config.toml` instead:

```toml
[mcp_servers.better-unraid]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "MCP_HTTP_BEARER_TOKEN"
```

Codex sends the value of the environment variable that `bearer_token_env_var` names as the bearer token. For the Codex CLI, set `MCP_HTTP_BEARER_TOKEN` to your token in the terminal before you start `codex`, for example with `export MCP_HTTP_BEARER_TOKEN=your-bearer-token` on macOS or Linux.

</details>

<details>
<summary><strong>Gemini CLI</strong></summary>

Google's [Gemini CLI README](https://github.com/google-gemini/gemini-cli#readme) says Gemini CLI is now designed for Gemini Code Assist Standard and Enterprise licenses and Code Assist for GitHub on Google Cloud, plus legacy paid API and Vertex keys, and that free individual access and Google AI Pro and Ultra moved to Antigravity CLI on June 18, 2026.

To start the server on your computer, add an entry to the `mcpServers` object in `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "better-unraid": {
      "command": "npx",
      "args": ["-y", "better-unraid-mcp@latest"],
      "env": {
        "UNRAID_API_URL": "https://tower.local/graphql",
        "UNRAID_API_KEY": "your-api-key"
      }
    }
  }
}
```

To connect to a server on Unraid, use this entry instead:

```json
{
  "mcpServers": {
    "better-unraid": {
      "httpUrl": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer your-bearer-token"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Antigravity</strong></summary>

The Antigravity App, CLI and IDE keep their servers in `mcp_config.json`. In the CLI, `agy mcp add` writes it for you. In the App, click **Customizations** in the sidebar, then **Installed**, and click **Copy Config File Path** in the header of the **MCP Servers** section to find the file. In the IDE, click **…** at the top of the agent side panel, select **MCP Servers**, then click **Manage MCP Servers** and **View raw config**.

To start the server on your computer:

```bash
agy mcp add -e UNRAID_API_URL=https://tower.local/graphql -e UNRAID_API_KEY=your-api-key \
  better-unraid -- npx -y better-unraid-mcp@latest
```

Or add an entry to the `mcpServers` object in `mcp_config.json`:

```json
{
  "mcpServers": {
    "better-unraid": {
      "command": "npx",
      "args": ["-y", "better-unraid-mcp@latest"],
      "env": {
        "UNRAID_API_URL": "https://tower.local/graphql",
        "UNRAID_API_KEY": "your-api-key"
      }
    }
  }
}
```

To connect to a server on Unraid instead:

```bash
agy mcp add --type http -H "Authorization: Bearer your-bearer-token" \
  better-unraid https://mcp.example.com/mcp
```

Or use this entry in `mcp_config.json` instead:

```json
{
  "mcpServers": {
    "better-unraid": {
      "serverUrl": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer your-bearer-token"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Grok Build</strong></summary>

Grok Build's Agents Window and its terminal UI, `grok`, both read `~/.cursor/mcp.json`. Create the file if it doesn't exist.

To start the server on your computer, add an entry to the `mcpServers` object in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "better-unraid": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "better-unraid-mcp@latest"],
      "env": {
        "UNRAID_API_URL": "https://tower.local/graphql",
        "UNRAID_API_KEY": "your-api-key"
      }
    }
  }
}
```

To connect to a server on Unraid, use this entry instead:

```json
{
  "mcpServers": {
    "better-unraid": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer your-bearer-token"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Grok Bot</strong></summary>

Grok Bot calls connectors from SpaceXSI servers and runs command servers on the Bot's cloud computer, so it has no entry that starts the server on your computer, and it connects to the server's public HTTPS address from [Connect from cloud clients](#connect-from-cloud-clients).

To connect to a server on Unraid, in the Grok Bot desktop app:

1. Open **Connect apps** from the sidebar and choose **Add a custom connector** at the bottom.
2. Enter a **Name**, such as `Better Unraid`, and pick the **Type** **Remote HTTPS**.
3. In **Server URL**, enter the public address, such as `https://mcp.example.com/mcp`.
4. Under **HTTP headers**, add the header `Authorization` with the value `Bearer ` followed by your token.
5. Choose **Add plugin**.

</details>

If your server uses a self-signed TLS certificate on the LAN, also set `UNRAID_ALLOW_SELF_SIGNED=true`. To turn on the SSH-backed tools (reading files like `/boot/logs/syslog-previous`, ZFS, running one-off commands, and the rest of the tools marked SSH below), also pass the `UNRAID_SSH_*` variables described under [Configuration](#configuration). `@latest` keeps you on the newest release; pin a version (for example `better-unraid-mcp@0.5.0`) if you want fully predictable behavior. A server on Unraid takes these settings from its template instead.

On claude.ai, add a server on Unraid as a custom connector, as in Claude Desktop: see [Add it to Claude as a custom connector](#3-add-it-to-claude-as-a-custom-connector).

ChatGPT on the web and the Gemini app aren't supported in this release, because the only sign-in their documentation describes for a custom server is OAuth, which this release doesn't offer; see [ChatGPT and the Gemini app](#chatgpt-and-the-gemini-app). The ChatGPT desktop app shares Codex's configuration, so it uses the Codex entry above.

#### Other ways to install

All of them run the same server. Apart from the Unraid container, and the Docker image if you run it on the Unraid box, none of them install anything there.

| Option | Details |
| --- | --- |
| Unraid container | Runs on the Unraid server itself, set up from the Unraid template. See [Run it on your Unraid server](#run-it-on-your-unraid-server). |
| Claude Desktop, one click | Download `better-unraid-mcp-<version>.mcpb` from the [latest release](https://github.com/mswdev/better-unraid-mcp/releases/latest) and open it. Claude Desktop asks for the URL and API key. |
| Claude Code plugin marketplace | `claude plugin marketplace add mswdev/better-unraid-mcp`, then `claude plugin install better-unraid@better-unraid-mcp`. The plugin reads `UNRAID_API_URL` and `UNRAID_API_KEY` from your environment. |
| Docker (remote HTTP transport, or stdio) | `ghcr.io/mswdev/better-unraid-mcp`. See [Docker](#docker-http-transport). |
| MCP Registry | Listed as `io.github.mswdev/better-unraid-mcp` for clients that browse the registry. |

#### Cautious quickstart (read-only)

Not ready to let a model touch anything? Add `MCP_READ_ONLY=true` to the environment above and the server registers only the read-only tools. The state-changing tools aren't refused at call time; they never appear at all. Pair that with a VIEWER-role API key and nothing in this server can change your machine.

### 3. Verify your setup

Before wiring up a client, run the built-in doctor with the same environment:

```bash
UNRAID_API_URL=https://tower.local/graphql UNRAID_API_KEY=... npx better-unraid-mcp doctor
```

It prints one line per check (GraphQL reachability and versions, schema skew against the server's API version, SSH when configured, rate limiting, and read-only mode) and exits non-zero when something is broken:

```text
✓ Reachable in 12 ms — Unraid 7.3.2, API 4.37.4+ad268301, online=true.
✓ Vendored schema matches the server API (4.37.4 vs 4.37.4+ad268301).
⚠ SSH: not configured (optional). Host tools (...) are unavailable; set UNRAID_SSH_* to enable them.
✓ Client-side rate limiting active: 90 request burst, 9/s refill.
✓ read-only mode: disabled — mutating tools are registered (each behind its confirm gate).
doctor: OK
```

### 4. Try it

Ask your client:

> "What's the status of my Unraid array?"

## Run it on your Unraid server

Instead of starting the server on your own computer with `npx`, you can run it as a container on the Unraid server (7.2 or newer). With **Autostart** on, Unraid starts it each time the array starts. It listens on your LAN at `http://SERVER-IP:3737/mcp`, where `SERVER-IP` is your server's LAN IP address, and MCP clients on your other computers connect to it with a bearer token. It has no web page of its own. Before you make it reachable from the internet, read [Security](#security).

### 1. Create an API key for the container

1. In the Unraid WebGUI, go to **Settings > Management Access > API Keys**.
2. Click **Create API Key**, then **Create New**.
3. Enter a name, such as `better-unraid-mcp`, and under **Roles** pick one:
   - **VIEWER** (read-only access), if you will set **Read-only mode** to `true` below.
   - **ADMIN** (full access), if the assistant should be able to change things. Starting or stopping the array and parity checks need it.
4. Click **Create** and copy the key.

### 2. Generate a bearer token

Clients must send this token with every request. Open the Unraid web terminal (the **>_** entry in the top-right menu of the WebGUI) and run:

```bash
openssl rand -hex 32
```

It prints 64 random characters. Copy them for the **Bearer token** field and for your MCP clients, and treat them like a password.

### 3. Add the container

**From the Apps tab.** Better-Unraid-MCP appears on the **Apps** tab once Community Applications lists it. If you find it there, click **Install**, fill in the fields as described in [step 4](#4-fill-in-the-template), and click **Apply**.

**From the template file.** If it isn't listed yet, add the template by hand:

1. In the Unraid web terminal, save the template into the folder on the flash drive where Unraid keeps your own container templates:

   ```bash
   mkdir -p /boot/config/plugins/dockerMan/templates-user
   wget -O /boot/config/plugins/dockerMan/templates-user/my-Better-Unraid-MCP.xml \
     https://raw.githubusercontent.com/mswdev/better-unraid-mcp/main/templates/better-unraid-mcp.xml
   ```

   When you click **Apply**, Unraid saves your settings over this same file as long as you keep the name `Better-Unraid-MCP`, so the template list keeps a single entry.
2. Open the **Docker** tab and click **Add Container** below the list of containers.
3. In the **Template** list, pick **Better-Unraid-MCP** under **[ User templates ]**.
4. Fill in the fields as described in [step 4](#4-fill-in-the-template) and click **Apply**.

**Then turn on Autostart.** Whichever way you added it, open the **Docker** tab and make sure the **Autostart** switch for Better-Unraid-MCP is **On**. Unraid starts the containers that have it on each time the array starts. With it off, the container stays stopped after the array or the server restarts until you start it yourself.

### 4. Fill in the template

These are the fields the template always shows, in its order. The ones under **Show more settings** can keep their defaults.

| Field | What to enter |
| --- | --- |
| **MCP port** | Keep `3737` unless something else on the server uses that port. Clients connect to `http://SERVER-IP:PORT/mcp` with this port. |
| **Appdata** | Keep `/mnt/user/appdata/better-unraid-mcp`. See [The appdata folder](#the-appdata-folder). |
| **Unraid API URL** | Your server's address followed by `/graphql`, chosen from the table below. |
| **Unraid API key** | The key from step 1. |
| **Bearer token** | The token from step 2. It must be at least 32 characters. |
| **Public URL** | Leave empty while you connect only from your LAN. Once HTTPS is in front of the server for cloud clients, enter the `https://` address they use, with `/mcp` straight after the host name, such as `https://mcp.example.com/mcp`. An `http://` address, or one with a folder before `/mcp` such as `https://example.com/unraid/mcp`, stops the container from starting. When **Allowed host names** is set, this host name is added to it. See [Connect from cloud clients](#connect-from-cloud-clients). |
| **Read-only mode** | `false` (the default) lets the assistant change things. Destructive tools refuse to act until the request is confirmed, and the assistant can confirm on its own. `true` removes every tool that can change the server; reading files over SSH still works. |
| **SSH host** | Leave empty unless you want the host tools. See [Host tools over SSH](#host-tools-over-ssh). |
| **SSH user** | Keep `root`. |
| **SSH password** | Leave empty unless you fill in **SSH host**. |
| **Allow self-signed certificate** | `true` only with the **Yes** setting in the table below. |

For **Unraid API URL**, check **Use SSL/TLS** under **Settings > Management Access** and use the matching address:

| Use SSL/TLS | Unraid API URL | Allow self-signed certificate |
| --- | --- | --- |
| No | `http://SERVER-IP/graphql`, for example `http://192.168.1.10/graphql` | `false` |
| Yes | `https://SERVER-IP/graphql`, for example `https://192.168.1.10/graphql`. The `http://` address only redirects to it. | `true`: the server uses its own self-signed certificate. |
| Strict | The `myunraid.net` address that **Local access URLs** on the same page lists, followed by `graphql`, for example `https://192-168-1-10.<hash>.myunraid.net/graphql`. With Strict, the IP address doesn't serve the API. | `false`: that certificate is trusted. |

Use your server's LAN address, never `localhost` or `127.0.0.1`: inside the container, those mean the container itself, not your Unraid server. If you changed the **HTTP port** or **HTTPS port** on that page, add it the way **Local access URLs** shows it, for example `https://192.168.1.10:8443/graphql`.

### 5. Check that it works

If the container stops right after **Apply**, click its icon on the **Docker** tab and choose **Logs**. The error near the end of the log says what stopped it. If the server refuses a value, the error names its variable; for example, `MCP_HTTP_BEARER_TOKEN` is the **Bearer token** field.

Then, from another computer on your LAN:

1. Open `http://SERVER-IP:3737/healthz` in a browser. It shows `{"status":"ok"}`.
2. In a terminal, send a request without the token:

   ```bash
   curl -i -X POST http://SERVER-IP:3737/mcp
   ```

   The answer starts with `HTTP/1.1 401 Unauthorized`: the server refuses requests that don't carry the bearer token. (With **Stateful sessions** left at `false`, opening `/mcp` in a browser gives `405 Method Not Allowed` instead, which is also expected; with it set to `true`, a browser gets the same `401`.)

Those two checks show that the server is up, not that it can reach the Unraid API. To check that, and SSH if you set it up, run the [doctor](#3-verify-your-setup) inside the container from the Unraid web terminal:

```bash
docker exec -u node Better-Unraid-MCP node /app/dist/index.js doctor
```

To add the server to an MCP client, open your client's entry under [Add the server to your MCP client](#2-add-the-server-to-your-mcp-client) and follow its part for a server on Unraid. Those entries use the server's HTTPS address, which [Connect from cloud clients](#connect-from-cloud-clients) sets up; that section also covers cloud clients, such as a custom connector in Claude. On your LAN the server answers at `http://SERVER-IP:3737/mcp`, and every request to it must carry the header `Authorization: Bearer YOUR-TOKEN`. That connection is plain HTTP, so the token crosses your LAN unencrypted.

### Host tools over SSH

The tools marked SSH in the [tool list](#tools) log in to your server over SSH from inside the container, as the **SSH user** (`root` by default). They can read any file on the server, even with **Read-only mode** set to `true`. With it `false`, they can also run any command once the assistant confirms it. To turn them on:

- **SSH host**: your server's LAN IP address, for example `192.168.1.10`, never `localhost`. SSH must be on under **Settings > Management Access > Use SSH** (Unraid turns it on by default). If you changed the **SSH port** there, set the same port in **SSH port** under **Show more settings**.
- **SSH user**: `root`.
- **SSH password**: the root password, the one you sign in to the WebGUI with. This is the simplest route.

To use a key instead, type the full path of the private key file itself in **SSH key file** (the folder picker can't select files), set **SSH key path** to `/ssh/private_key` (both under **Show more settings**), and leave **SSH password** empty. If the path you type doesn't exist, Unraid creates a folder there, and the server won't start while **SSH host** and **SSH key path** are set. The server runs as user ID 1000, so that user must be able to read the key file; a key that only root can read doesn't work, and anything else on the server that runs as user ID 1000 can read the key too.

With **SSH host** filled in and neither a password nor a key path, the container doesn't start.

### The appdata folder

The **Appdata** folder is `/data` inside the container. On every start, the container makes it owned by root and writable only by root. That is on purpose: with Unraid's **Use Tailscale** option on, Tailscale keeps its state there, in `.tailscale_state`, and the server must not be able to change it. The server keeps its own data in the `server` sub-folder (`/mnt/user/appdata/better-unraid-mcp/server`), which belongs to user ID 1000. This release stores nothing there yet. [Docker](#docker-http-transport) has the details.

### Updating, stopping and health

- **Updating.** When a new image is published, the **Docker** tab offers **apply update** for the container; **Check for Updates** looks right away. Unraid pulls the new image and recreates the container with your settings, and the appdata folder stays.
- **Stopping.** When you stop the container, the server lets running tool calls finish for up to 5 seconds, then exits.
- **Health.** The **Docker** tab shows the result of the container's health check: `starting` until the first check passes, then `healthy` or `unhealthy`. Healthy means the server answers `/healthz` inside the container; it doesn't mean the server can reach the Unraid API, which the doctor above checks. Unhealthy means that check failed three times in a row; look at the container's **Logs**.

## Connect from cloud clients

A cloud client, such as a custom connector in Claude, connects to the server from its vendor's servers, not from your computer, even when you type in its desktop or mobile app. Anthropic's [help article on custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) says that for every Claude client, including claude.ai, Claude Desktop, Cowork and the mobile apps, Claude reaches a custom connector "from Anthropic's cloud infrastructure, rather than from your local device". The LAN address `http://SERVER-IP:3737/mcp` is out of its reach, so the server first needs a public HTTPS address.

That help article, Anthropic's [connector guide](https://claude.com/docs/connectors/custom/add-unlisted) and its [troubleshooting page](https://claude.com/docs/connectors/building/troubleshooting) set these rules for that address:

- **HTTPS on port 443, reachable from the public internet.** Claude can't connect to a URL that names another port, such as `https://example.com:8443/mcp`.
- **A host name with a public IPv4 address.** It needs an `A` record in public DNS, because connectors are IPv4-only.
- **No private or carrier-grade NAT addresses.** Claude refuses a host name that resolves to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` or `100.64.0.0/10`, to a loopback or link-local address, or to a mix of public and private addresses.

Anyone who reaches that address with the bearer token can use every tool the server offers, so read [Before you expose it to the internet](#before-you-expose-it-to-the-internet) first.

### 1. Give the server a public HTTPS address

Pick a route. Each one ends with the [two checks](#2-check-the-public-address) in the next step.

- [A reverse proxy with your own domain](#a-reverse-proxy-with-your-own-domain), if your router has a public IPv4 address and can forward port 443.
- [Cloudflare Tunnel](#cloudflare-tunnel), if your domain is on Cloudflare. You forward no ports.
- [Tailscale Funnel](#tailscale-funnel), through Unraid's **Use Tailscale** option, if you have a Tailscale account. You need no domain and forward no ports.

#### The Public URL field

Every route has a step that enters the public address in the template's **Public URL** field: on the **Docker** tab, click the container's icon, choose **Edit**, fill in the field and click **Apply**. Enter the address exactly as you will give it to Claude, with `/mcp` straight after the host name and no port, such as `https://mcp.example.com/mcp`. The server accepts a port, but Claude connects only on 443. In this release the server does two things with the address:

- **It checks it at start-up.** The address must start with `https://`, have `/mcp` straight after the host name (a trailing slash is accepted), and have no user name, password, query string or fragment. Anything else stops the container, so it then doesn't answer on your LAN either. Check that the container is running after **Apply**.
- **It adds the host name to Allowed host names.** When **Allowed host names** (under **Show more settings**) is set, the server accepts the Public URL's host name as well. When that field is empty, the server accepts any host name, and Public URL changes nothing.

The field doesn't make the server reachable; the route does.

#### A reverse proxy with your own domain

You need a domain whose DNS you manage, a public IPv4 address on your router, and a reverse proxy that serves HTTPS. If the internet address your router shows is in `100.64.0.0/10`, it is a carrier-grade NAT address, which Claude refuses; use another route.

1. In your domain's DNS, point a host name such as `mcp.example.com` at your public IPv4 address. On your router, forward TCP port 443 to the proxy.
2. Give the proxy a TLS certificate for that name.
3. Make the proxy forward that name to the server's LAN address and MCP port, `http://SERVER-IP:3737` (if the proxy runs in a container, `localhost` would mean that container, not the server), with these settings:
   - **Pass the `Host` header through unchanged.** The server checks it only when **Allowed host names** is set, and then refuses a name that isn't on that list with `403` and `Invalid Host header`.
   - **Don't buffer responses**, so each keep-alive reaches the client when the server sends it.
   - **Allow long-lived responses.** A tool call can run for minutes. If the proxy limits how long it waits for a response to begin, or for its next part, keep that limit above 25 seconds, and don't cap how long a response may last.
4. Set **Public URL** to `https://mcp.example.com/mcp`.
5. Run the [two checks](#2-check-the-public-address).

The keep-alive is why those settings matter. The answer to a tool call is a stream. With **Stateful sessions** left at `false`, as in the template, while the call runs the server sends a `: keepalive` line 25 seconds after the request arrives and another every 25 seconds until the result, and a slow call's answer begins no later than that first keep-alive. With **Stateful sessions** set to `true`, a 2025-era client gets one every 15 seconds instead ([Remote HTTP transport](#remote-http-transport) has the details). A proxy with an idle timeout closes a connection on which nothing has arrived for the length of that timeout; nginx's default (`proxy_read_timeout`) is 60 seconds. Each keep-alive restarts that clock. A proxy that buffers the answer still holds the keep-alives back from Claude and from anything in front of the proxy, so they see nothing until the result.

An nginx example; replace the host name, the certificate paths and `192.168.1.10` with your own:

```nginx
server {
    listen 443 ssl;
    server_name mcp.example.com;

    ssl_certificate     /etc/nginx/certs/mcp.example.com.crt;
    ssl_certificate_key /etc/nginx/certs/mcp.example.com.key;

    location / {
        proxy_pass http://192.168.1.10:3737;
        proxy_set_header Host $host;
        proxy_buffering off;
    }
}
```

Without `proxy_set_header Host $host;`, nginx sends the address from `proxy_pass` as the host name. `proxy_buffering off;` turns buffering off for this site; the server's streamed answers also carry `X-Accel-Buffering: no`, which tells nginx the same for each answer. The default `proxy_read_timeout` of 60 seconds is already above 25.

If a firewall, WAF or bot protection in front of the server answers Claude with `403` (or a rate limiter with `429`), allow Anthropic's outbound addresses in it, or exempt `/mcp` from the rule. Anthropic lists them on its [IP addresses](https://platform.claude.com/docs/en/api/ip-addresses) page; today they are `160.79.104.0/21` and `153.61.208.0/20`. All Anthropic customers share these addresses, so allowing them doesn't replace the bearer token.

#### Cloudflare Tunnel

You need a Cloudflare account and a domain on Cloudflare. The connector, `cloudflared`, runs in a container on your server and opens outbound connections to Cloudflare, so you forward no ports on your router. The Cloudflare steps follow Cloudflare's [Get started](https://developers.cloudflare.com/tunnel/get-started/) page. Step 3 runs Cloudflare's Docker command, `cloudflared tunnel --no-autoupdate run`, with the token in `TUNNEL_TOKEN`, the environment variable Cloudflare lists for `--token`.

1. In the Cloudflare dashboard, go to **Networking > Tunnels** and select **Create Tunnel**. Enter a name, such as `unraid-mcp`, and select **Create Tunnel**.
2. Copy the tunnel token, the long string starting with `eyJ` that Cloudflare shows in the commands under **Install and Run** when you create the tunnel. You can copy it again later from the **Tunnel token** card on the tunnel's **Overview** tab. Cloudflare says anyone with the token can run the tunnel, so treat it like a password.
3. Run the connector on Unraid. On the **Docker** tab, click **Add Container** and fill in:
   - **Name**: `cloudflared`
   - **Repository**: `cloudflare/cloudflared:latest`
   - Switch the form from **Basic View** to **Advanced View**, and enter `tunnel --no-autoupdate run` in **Post Arguments**.
   - Click **Add another Path, Port, Variable, Label or Device**, set **Config Type** to **Variable**, **Name** to `Tunnel token`, **Key** to `TUNNEL_TOKEN` and **Value** to the token, set **Password Mask** to **Yes**, and click **Add**.

   Click **Apply**, then turn the container's **Autostart** on. Back in the Cloudflare dashboard, select **Continue** once the tunnel connects.
4. On the tunnel's page, under **Routes**, select **Add route**, then **Published application**. Under **Hostname**, enter a subdomain such as `mcp` and pick your domain. For **Service URL**, enter `http://SERVER-IP:3737`, the server's LAN address and MCP port; `localhost` would mean the `cloudflared` container itself. Select **Add route**.
5. Set **Public URL** to `https://mcp.example.com/mcp`, with your host name.
6. Run the [two checks](#2-check-the-public-address).

Cloudflare applies its WAF, bot protection and DDoS protection to traffic through a tunnel. If one of them answers Claude with `403`, allow Anthropic's outbound addresses as described at the end of [the reverse proxy route](#a-reverse-proxy-with-your-own-domain). Cloudflare also documents that a tunnel buffers a response unless it has the header `Content-Type: text/event-stream`, and that it answers with error 524 when the server "did not provide an HTTP response" within its 125-second Proxy Read Timeout. The server sends its answers to MCP requests as `text/event-stream`, and with **Stateful sessions** left at `false` a slow call's answer begins no later than its first keep-alive, 25 seconds in. If **Allowed host names** is set and `/mcp` answers `403` with `Invalid Host header`, set the route's **HTTP Host Header** to your public host name.

#### Tailscale Funnel

Unraid's **Use Tailscale** option adds the container to your tailnet as a device of its own, and Tailscale Funnel publishes it at `https://better-unraid-mcp.TAILNET.ts.net`, where `TAILNET.ts.net` is your tailnet's DNS name. You need a Tailscale account, but no domain, and you forward no ports. Tailscale describes Funnel as beta and says Funnel traffic "is subject to non-configurable bandwidth limits", without publishing the limits.

1. Prepare your tailnet in the Tailscale admin console. On the **DNS** page, make sure MagicDNS is on, and under **HTTPS Certificates** select **Enable HTTPS**. The same page shows your tailnet DNS name, such as `tail1234.ts.net`. Then, on the **Access controls** page, expand the Funnel section and select **Add Funnel to policy**.
2. When you fill in the template ([step 4](#4-fill-in-the-template)), switch **Use Tailscale** on before the first **Apply**. The template fills in the Tailscale fields; check them:
   - **Tailscale Hostname**: `better-unraid-mcp`. It must be unique in your tailnet.
   - **Tailscale Userspace Networking**: **Enabled**. Unraid's documentation says that on the default bridge network the container's original address stays reachable only with it enabled, so clients on your LAN keep using `http://SERVER-IP:3737/mcp`.
   - **Tailscale Serve**: change **Serve** to **Funnel**. With Serve, the value the template selects, only devices in your tailnet can reach the server.
3. Set **Public URL** to `https://better-unraid-mcp.TAILNET.ts.net/mcp` and click **Apply**.
4. Open the container's **Logs** (click its icon on the **Docker** tab), open the link after **To authenticate, visit**, sign in to Tailscale and approve the container. The server doesn't start until you do.
5. Tailscale says the public DNS record can take up to 10 minutes to appear. Then run the [two checks](#2-check-the-public-address) with `https://better-unraid-mcp.TAILNET.ts.net`.

Keep in mind:

- **Switch Use Tailscale on at the first Apply.** Unraid keeps the template's Tailscale settings only when **Use Tailscale** is on as you click **Apply**; if you install without it, it keeps only **Tailscale State Directory**. To turn Tailscale on later, edit the container, switch **Use Tailscale** on, and set **Tailscale Hostname** to `better-unraid-mcp`, **Tailscale Userspace Networking** to **Enabled** and **Tailscale Serve** to **Funnel**. Then switch **Tailscale Show Advanced Settings** on, set **Tailscale Serve Port** to `3000` (the port inside the container, not 3737) and **Tailscale Serve Target** to `http://127.0.0.1`, and check that **Tailscale State Directory** reads `/data/.tailscale_state`.
- **Port 443 only.** Funnel can also listen on ports 8443 and 10000, but Claude connects only on 443. Leave **Tailscale Serve Protocol Port** empty, which means 443.
- **Allowed host names.** Funnel passes the `ts.net` host name on to the server. If you set **Allowed host names**, it must include that name; with **Public URL** set to the `ts.net` address, the server adds it for you.
- **The name becomes public.** Once the container uses HTTPS, its name, `better-unraid-mcp.TAILNET.ts.net`, is in the public Certificate Transparency log, which anyone can read. Tailscale documents this on its HTTPS page.
- **State folder.** Leave **Tailscale State Directory** at `/data/.tailscale_state`. The container refuses to start if the state folder is inside the `server` sub-folder, or if it isn't owned by root or is writable by anyone but root.

### 2. Check the public address

Run these two checks with your public address in place of `https://mcp.example.com`. If you can, run them from outside your home network, for example on a phone with Wi-Fi off: Anthropic warns that a name can resolve to a different address inside your network than outside it.

1. Open `https://mcp.example.com/healthz` in a browser. It shows `{"status":"ok"}`.
2. In a terminal, send a request without the token:

   ```bash
   curl -i -X POST https://mcp.example.com/mcp
   ```

   The first line of the answer shows `401`, for example `HTTP/1.1 401 Unauthorized` or `HTTP/2 401`: the request reached the server, which refuses it without the bearer token.

If the second check answers `403` with `Invalid Host header`, **Allowed host names** is set and the request arrived with a host name that isn't on it. Set **Public URL** to this address, or make the proxy pass the `Host` header through. For any other answer, check the address and port the route forwards to, and that the container is running.

### 3. Add it to Claude as a custom connector

These are Anthropic's steps from its [connector guide](https://claude.com/docs/connectors/custom/add-unlisted) and [help article](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), for a Free, Pro, Max or Ultra plan, on claude.ai or in Claude Desktop:

1. Go to **Customize > Connectors**.
2. Select **Add**, then **Add custom connector**.
3. Enter the Public URL, such as `https://mcp.example.com/mcp`, and a name if the dialog asks for one. Click **Continue**.
4. Check the sign-in method. The server answers Claude's first request with `401` and offers no OAuth sign-in. On 2026-12-10, after that answer, the dialog showed **API key** as the **Detected** sign-in method, with **Send as** set to **Authorization: Bearer**. Keep both and paste the bearer token alone; Claude adds `Bearer ` itself.

   If your dialog offers no **API key**, choose **No sign-in** and add a request header instead: the header `authorization` with the value `Bearer ` followed by your token, including the space. Claude sends a request header's value exactly as you type it.
5. Click **Add**. If the connector then shows **Connect**, click it.

To use it in a conversation, click **+** in the chat and turn the connector on under **Connectors**.

- On the Free plan you can add one custom connector. On Team and Enterprise plans, an Owner adds it under **Organization settings > Connectors**, and everyone who uses it shares the one token.
- You can't change the sign-in settings or the address of a connector after you add it. To change the token or the address, remove the connector (its three-dot menu, then **Remove**) and add it again.
- Other Claude products that use your account's connectors see this one too. At the time of writing that includes Claude Duet, which Anthropic says runs on your Claude account, "so the memory, skills, and connectors you've set up in Claude are there". Anthropic also says some connectors have limited features in Duet.

#### If Claude can't connect

Anthropic's [troubleshooting page](https://claude.com/docs/connectors/building/troubleshooting) lists these causes, among others:

- **"Couldn't reach the MCP server", with nothing in your proxy's or the server's logs**: the host name resolves to a private or carrier-grade NAT address, has no public `A` record, or resolves differently outside your network. Check it with a public DNS lookup.
- **`403` or `429` from something in front of the server**: allow Anthropic's outbound addresses, as described at the end of [the reverse proxy route](#a-reverse-proxy-with-your-own-domain).
- **A redirect to another host**: Claude drops the `Authorization` header when it follows one. Enter the address the server answers on, not one that redirects to it.

### What to expect in Claude

- **Limits.** For claude.ai and Desktop, Anthropic lists a maximum tool result size of "\~150,000 characters" and a tool call timeout of "240 seconds per tool call". `user_script_run` lets a script run for up to 300 seconds, and `flash_backup` gives its archive step up to 15 minutes, so a long script or a large backup can take longer than Claude waits.
- **Confirmation prompts.** Destructive tools refuse to act until the request is confirmed, and the assistant can confirm on its own by sending `confirm: true` (the riskiest tools also need `acknowledge_risk: true`). With the template's settings, you see a prompt only when the assistant hasn't confirmed and the client uses protocol revision 2026-07-28 and says it can show one; the server then asks you through the client instead of refusing. On an older revision, with **Stateful sessions** left at `false` as in the template, the tool refuses and tells the assistant to call again with `confirm: true` (and `acknowledge_risk: true` for the riskiest tools), which it can do without asking you. Anthropic's [elicitation page](https://claude.com/docs/connectors/building/elicitation) says Claude asks the server which revisions it supports, and this server lists 2026-07-28, but also that some Claude connections use the older handshake without asking. It says not to rely on these forms in Claude before 2026-07-28, and that Claude can't always show one.
- **Live resources.** Anthropic lists resource subscriptions among the features Claude doesn't support yet, and the live resources send their updates through subscriptions.

### ChatGPT and the Gemini app

ChatGPT's custom MCP servers on the web and the Gemini app's custom apps also take a server URL, but the only sign-in their documentation describes is OAuth, which this release doesn't offer. OpenAI's [guide](https://developers.openai.com/api/docs/guides/custom-mcp-server) lists three authentication options, OAuth, No authentication, and OAuth or no authentication, and its [authentication page](https://developers.openai.com/plugins/build/auth) says ChatGPT can't "present custom API keys". Google's [help page](https://support.google.com/gemini/answer/17209137) describes connecting through Dynamic Client Registration, or with credentials you enter under **Advanced features**. Neither documents a way to send this server's bearer token, so neither can connect to it yet. Don't work around that by turning authentication off: never run the server without its bearer token where the internet can reach it (see [Security](#security)).

## Tools

Read-only tools never change anything. Destructive tools always require `confirm: true`; without it they refuse and leave your server alone.

| Category | Tools |
| --- | --- |
| [System and storage](#system-and-storage) | 14 |
| [Array control](#array-control) | 3 |
| [Docker](#docker) | 9 |
| [Virtual machines](#virtual-machines) | 4 |
| [Notifications](#notifications) | 8 |
| [Observability](#observability) | 4 |
| [Plugins](#plugins) | 4 |
| [ZFS (SSH)](#zfs-ssh) | 4 |
| [Host configuration (SSH)](#host-configuration-ssh) | 7 |
| [Backup (SSH)](#backup-ssh) | 1 |
| [User Scripts (SSH)](#user-scripts-ssh) | 2 |
| [API keys](#api-keys) | 2 |
| [UPS](#ups) | 1 |
| [Host shell (optional, needs SSH)](#host-shell-optional-needs-ssh) | 2 |
| [Raw GraphQL (advanced)](#raw-graphql-advanced) | 2 |

### Speed and safety

The SSH channel is one kept-alive connection: it connects lazily, sends keepalive probes, reconnects on its own, and closes after `UNRAID_SSH_IDLE_SECONDS` of idle time, so commands don't pay for a new handshake each time. GraphQL requests reuse a keep-alive HTTP agent and have a hard 30-second timeout, and idempotent queries get a small jittered retry on transient failures. The busiest reads (`system_metrics`, `array_status`, `docker_container_list`) come from a 5-second snapshot cache, and detailed output includes `data_age_ms` so you can see how fresh the data is. Long-running `shell_exec` and `docker_container_update` calls send MCP progress notifications when the client asks for them (stdio, stateless 2026-07-28 HTTP SSE, or session-mode HTTP).

All tool output goes through secret redaction: your configured API key, SSH password, and bearer token, plus credential-shaped key/value pairs and JWTs, come back as `[redacted]`. A client-side rate limiter keeps request bursts inside the Unraid API's throttle, and oversized JSON results are truncated into an envelope that still parses with `JSON.parse`.

### System and storage

<details>
<summary>14 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `system_info` | read-only | OS, kernel, uptime, hostname, and CPU summary. |
| `array_status` | read-only | Array state, capacity, current parity-check status, and per-disk health. |
| `parity_history` | read-only | Recent parity checks (date, status, errors, speed). |
| `disk_list` | read-only | Physical disks with model, size, SMART status, temperature, and partitions. |
| `disk_smart_report` | read-only | Full smartctl attribute report for one disk (SSH). |
| `disk_spin` | mutation | Spins a disk up or down (SSH; `confirm`): array slots through emhttpd so the state stays consistent, unassigned `/dev/sdX` through sdspin (ATA only). |
| `share_list` | read-only | User shares with usage; filter by name. |
| `mover_status` | read-only | Whether the mover (cache-to-array migration) is running, plus its schedule. |
| `system_health` | read-only | One severity-scored health rollup (OK / WARNING / CRITICAL) across array, capacity, disks and temperatures, parity, notifications, UPS, and container update status (updates, rebuild-ready, or unknown). Start here. |
| `connection_doctor` | read-only | Self-test of this MCP server's plumbing: GraphQL reachability and latency, API key validity, versions, schema skew (vendored schema vs the server's API version), SSH connectivity, rate-limit config, and read-only mode. Run it first when something misbehaves; it is also available as `npx better-unraid-mcp doctor`. |
| `gpu_metrics` | read-only | GPU utilization over SSH: full metrics from nvidia-smi, a one-line summary (frequency, idle share, engine load, GPU clients) parsed from intel_gpu_top, or a clear report when neither is present. |
| `process_list` | read-only | The host's busiest processes by CPU or memory (SSH). |
| `mover_action` | destructive | Starts or stops the mover over SSH (requires `confirm: true`). Stopping can leave partial files on the destination. |
| `system_power` | destructive | Reboots or shuts down the whole server over SSH. Requires `confirm: true` and `acknowledge_risk: true`. |

</details>

### Array control

Both tools require an API key with the **ADMIN** role. They report that the request was issued; run `array_status` afterward to confirm the result.

<details>
<summary>3 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `array_action` | destructive | Starts or stops the array. Stopping takes every share, container, and VM offline, so `stop` also requires `acknowledge_risk: true`. |
| `array_disk_action` | destructive | Adds a disk to the array (checks first that the array is STOPPED), mounts or unmounts an array disk, or clears disk statistics. The Unraid API (4.37+) no longer supports removing a disk, so use the web UI for that. Requires `confirm` + `acknowledge_risk`. |
| `parity_check` | destructive | Starts (optionally correcting), pauses, resumes, or cancels a parity check. |

</details>

### Docker

<details>
<summary>9 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `docker_container_list` | read-only | Containers with state, image, and update availability; filter by name. |
| `docker_container_logs` | read-only | Recent log lines for a container, with tail and time-based paging. |
| `docker_network_list` | read-only | Docker networks (driver, scope, IPv6/internal/attachable). |
| `docker_port_conflicts` | read-only | Container and LAN port conflicts. |
| `docker_stats` | read-only | Per-container CPU, memory, network, and block IO usage, hungriest first. Uses a fresh sample from the live WebSocket subscription when one exists and otherwise falls back to `docker stats` over SSH (see Host shell); the response says which source it used. |
| `docker_container_action` | destructive | Start, stop, pause, unpause, or restart a container (restart uses the API's native restart mutation, API 4.37+). |
| `docker_container_remove` | destructive | Permanently deletes a container (irreversible) and optionally its image. Needs Unraid 7.3+. |
| `docker_container_update` | destructive | Pulls the latest image and recreates containers, by id or all with updates. Needs Unraid 7.3+. |
| `docker_autostart_set` | destructive | Sets which containers start on boot without losing the existing boot order. Needs Unraid 7.3+. |

</details>

### Virtual machines

<details>
<summary>4 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `vm_list` | read-only | Virtual machines with run state; filter by name. |
| `vm_action` | destructive | Start, stop, pause, resume, forceStop, reboot, or reset a VM by name or id. `forceStop` and `reset` are ungraceful and also require `acknowledge_risk: true`. |
| `vm_snapshot_list` | read-only | Lists a VM's libvirt snapshots through virsh (SSH; the GraphQL API doesn't expose them). |
| `vm_snapshot_create` | destructive | Creates an EXTERNAL disk snapshot through virsh, the same way Unraid 7 does. Requires `confirm` + `acknowledge_risk`. Revert and delete stay in the Unraid UI on purpose. |

</details>

### Notifications

<details>
<summary>8 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `notification_overview` | read-only | Unread and archived counts broken down by importance. |
| `notification_list` | read-only | Notifications by type (`unread` or `archive`) with paging; the source of truth for ids. |
| `notification_alerts` | read-only | Deduplicated unread warnings and alerts: the "needs attention now" view. |
| `notification_archive` | mutation | Archives or unarchives notifications (reversible, no confirmation needed). The API swallows per-id failures, so verify with `notification_list`. |
| `notification_unread` | mutation | Marks one notification as unread again (reversible, no confirmation needed). |
| `notification_create` | mutation | Creates a notification (no confirmation needed). |
| `notification_recalculate` | mutation | Re-syncs cached overview counts from disk (no confirmation needed). |
| `notification_delete` | destructive | Permanently deletes notifications (irreversible). |

</details>

### Observability

<details>
<summary>4 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `log_list` | read-only | The server's log files with size and last-modified time. |
| `log_read` | read-only | Tails or windows a log file (default 100 lines, max 2000), with paging hints. |
| `system_metrics` | read-only | Point-in-time CPU load, memory pressure, per-interface network rates, and server time. Temperature data is opt-in. |
| `metrics_history` | read-only | Recent CPU, memory, and network history from the opt-in in-memory recorder (`MCP_METRICS_HISTORY=true`): 30-second min/avg/max buckets for up to 24 hours, with gaps reported as gaps. When recording is off, it says how to turn it on. |

</details>

### Plugins

<details>
<summary>4 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `plugin_list` | read-only | Installed API plugins and OS `.plg` plugins. |
| `plugin_add` | destructive | Installs API plugins by npm package name, then restarts the Unraid API. `npm install` on your server runs package lifecycle scripts, so only install packages you trust. |
| `plugin_remove` | destructive | Uninstalls API plugins by npm package name, then restarts the Unraid API. |
| `plugin_install_plg` | destructive | Installs a native Unraid OS plugin from a `.plg` URL. A `.plg` runs arbitrary code as root, so this requires `confirm` + `acknowledge_risk`. Only install from sources you trust. |

</details>

### ZFS (SSH)

ZFS ships with Unraid 6.12+. These tools say so plainly when no pools exist.

<details>
<summary>4 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `zfs_status` | read-only | Pool health and capacity, plus ARC memory usage. |
| `zfs_dataset_list` | read-only | Datasets with used and available space and mountpoints; optional pool filter. |
| `zfs_snapshot_list` | read-only | Snapshots with size and creation time; optional dataset filter. |
| `zfs_snapshot_action` | destructive | Create, destroy, or roll back a snapshot. Rollback discards everything after the snapshot, so this requires `confirm` + `acknowledge_risk`. |

</details>

### Host configuration (SSH)

The GraphQL API has nothing for services, share changes, or unassigned devices, so these tools use the same mechanisms as the web UI: the `/etc/rc.d/rc.*` scripts, emhttpd's form handler through `emcmd`, and the Unassigned Devices plugin. Every write is checked by reading the result back.

<details>
<summary>7 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `service_list` | read-only | Running, stopped, or not-installed state of samba, nfs, sshd, docker, libvirt, and tailscale. |
| `service_action` | destructive | `restart`, `start`, or `stop` one of those services, then check its status. `stop` needs `allow_stop: true`, and stopping docker or libvirt is refused (use `array_action`). Requires `confirm` + `acknowledge_risk`. |
| `unassigned_list` | read-only | Disks outside the array, pools, and flash, with partitions, filesystems, and mount points. |
| `unassigned_action` | destructive | Mounts or unmounts an unassigned partition through the Unassigned Devices plugin (`rc.unassigned`) and checks the result with lsblk. Refuses when the plugin isn't installed. Requires `confirm` + `acknowledge_risk`. |
| `share_create` | destructive | Creates a user share through emhttpd with a validated subset of settings (comment, allocator, cache mode and pool, SMB export and security), then checks the written `.cfg`. Requires `confirm` + `acknowledge_risk`. |
| `share_edit` | destructive | Changes that same subset of settings on an existing share, leaves the other settings alone, and checks the result by reading it back. Requires `confirm` + `acknowledge_risk`. |
| `share_delete` | destructive | Deletes an EMPTY share's configuration. It never deletes files and refuses while the share holds data. Requires `confirm` + `acknowledge_risk`. |

</details>

### Backup (SSH)

<details>
<summary>1 tool</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `flash_backup` | destructive | Archives the flash (USB boot) device into a user share as `/mnt/user/<share>/flash-backups/flash-backup-<scope>-<timestamp>.tar.gz`: `/boot/config` by default, or the whole flash with `full: true`. Each archive is checked with `tar -tzf`, and `keep: N` prunes older archives of the same scope (config backups never prune full ones, and the reverse) and lists what it removed. The archive contains your license key, API keys, and passwords, so it stays on your array. Requires `confirm` + `acknowledge_risk`. |

</details>

### User Scripts (SSH)

<details>
<summary>2 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `user_script_list` | read-only | Lists scripts managed by the User Scripts plugin, and says whether the plugin is missing or installed with no scripts yet. |
| `user_script_run` | destructive | Runs one user script with the plugin's noexec-safe runner, optionally passing it positional arguments through `args` (see [Script arguments](#script-arguments)). A user script is arbitrary code run as the SSH user (typically root), so this requires `confirm` + `acknowledge_risk`. |

</details>

#### Script arguments

`user_script_run` takes an optional `args` list. Each item reaches the script as exactly one positional argument (`$1`, `$2`, ...), in the order given and literally: spaces, quotes, `$(...)`, backticks, globs, and empty strings arrive as plain text, and nothing in them is expanded or run. Leave `args` out and the script runs with no arguments, exactly as before.

- Up to 32 arguments, 4,096 characters each and 16,384 in total (most emoji count as two). An argument can't contain a NUL character or broken Unicode (an unpaired surrogate). Anything outside these limits is rejected before anything is sent over SSH.
- The arguments appear as a JSON array in the confirmation prompt (and in the refusal when a flag is missing), so you approve the exact invocation. Values that look like credentials (such as `token=...`) show as `[redacted]` in the refusal. Supplying arguments never skips `confirm` or `acknowledge_risk`. The tool doesn't add them to a completed run's output, but a script that prints its own arguments will show them in its stdout.
- In that prompt, anything other than plain letters, digits, punctuation, symbols, and the ordinary space is shown as a JSON escape (`\uXXXX`, or `\n` and `\t` for newlines and tabs): zero-width and other invisible characters, right-to-left overrides, non-breaking spaces, combining marks, and the like. So hidden characters can't slip into the prompt, and the script still receives them exactly as sent. Letters are always shown as they are, so look-alike letters from other alphabets, right-to-left text (which can change how nearby arguments are ordered on screen), and very long arguments still need a careful read.
- Arguments aren't a secret channel: anyone who can list processes on the server can read a command line. Keep credentials in protected config or secret files that the script reads itself.
- The plugin's own argument prompt (`argumentDescription` and `argumentDefault`) is ignored, and no defaults are filled in. Pass every value explicitly.

Arguments make a small launcher reusable. Save this as a user script named `homeserver-maintenance` and keep the real logic in a file you version-control:

```bash
#!/usr/bin/env bash
exec bash /mnt/user/scripts/maintenance.sh "$@"
```

One registered script then covers many operations:

```json
{
  "name": "homeserver-maintenance",
  "args": ["restart", "cloudflared", "--wait", "30"],
  "timeout_seconds": 120,
  "confirm": true,
  "acknowledge_risk": true
}
```

`maintenance.sh` receives `restart`, `cloudflared`, `--wait`, and `30` as `$1` through `$4`.

### API keys

These tools hand the model the credentials that control access to your server, so use them with the same care as the keys themselves.

<details>
<summary>2 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `apikey_list` | read-only | Lists configured API keys (name, roles, permissions, created). Key values are never selected or returned. |
| `apikey_manage` | destructive | Creates, updates, adds or removes roles on, or deletes API keys. Requires `confirm` + `acknowledge_risk`. The key value is shown exactly once, at creation. Deleting the key this MCP server uses locks it out. |

</details>

### UPS

<details>
<summary>1 tool</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `ups_status` | read-only | Live UPS telemetry from apcupsd: status (`ONLINE`, `ONBATT`, `LOWBATT`, ...), battery charge and runtime, and power load. When apcaccess has nothing to report, it says "no live UPS data" instead of erroring or inventing a healthy reading. That includes NUT-managed servers, which the Unraid API can't see. |

</details>

### Host shell (optional, needs SSH)

The GraphQL API can't reach everything: old boot logs under `/boot/logs`, `/proc`, one-off commands. These tools fill that gap over SSH. They are off by default and turn on only when you set the `UNRAID_SSH_*` variables (see [Configuration](#configuration)); without them they refuse and explain how to set it up. `docker_stats` also falls back to this channel when no fresh live sample is available.

<details>
<summary>2 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `file_read` | read-only | Tails any absolute file path on the host (default 200 lines, max 2000). An optional `pattern` greps on the server first, so searching huge logs stays cheap. |
| `shell_exec` | destructive | Runs an arbitrary command as the SSH user (typically root). Every call requires `confirm: true`. Output is capped, and timeouts are enforced (default 30 s, max 120 s). |

</details>

### Raw GraphQL (advanced)

These cover the parts of the Unraid API that no dedicated tool wraps yet, such as users and registration. Use a dedicated tool when one exists, because the dedicated tools handle server quirks that these passthroughs don't. The full schema ships with the package at `schema/unraid.graphql`.

<details>
<summary>2 tools</summary>

| Tool | Type | Description |
| --- | --- | --- |
| `graphql_query` | read-only | Runs an arbitrary GraphQL query and returns the raw JSON. Query operations only; output is capped. Validated against the vendored schema before sending, with did-you-mean hints; `dry_run: true` validates without sending. |
| `graphql_mutation` | destructive | Runs an arbitrary GraphQL mutation. Requires `confirm: true` on every call, plus `acknowledge_risk: true` when it selects a known-dangerous field (`setState`, `forceStop`, `reset`, `configureUps`). Verify results with a follow-up read. Validated against the vendored schema before the confirm gate; `dry_run: true` validates without sending and needs no confirm. |

</details>

> [!NOTE]
> Tool behavior is checked against the vendored Unraid API 4.37.4 schema and covered by unit tests at 100% coverage. The read-only tools have been run against a live Unraid 7.3 server, but the write paths haven't been widely exercised on live servers yet. Treat destructive tools with care, and please [open an issue](https://github.com/mswdev/better-unraid-mcp/issues) if anything misbehaves.

## MCP features beyond tools

The server is built on the MCP TypeScript SDK v2 (protocol revision 2026-07-28). Clients on older revisions are negotiated down automatically.

| Feature | Details |
| --- | --- |
| Interactive confirmation (elicitation) | When your client declares form elicitation, gated tools show a confirmation prompt instead of refusing (tier-2 actions ask for two checkboxes with the blast-radius warning). On `2026-07-28` (STDIO and stateless HTTP) this uses `input_required` with a signed, single-use `requestState` bound to the tool and target arguments; on `2025-*` (STDIO or `MCP_HTTP_SESSIONS=true`) it uses `elicitation/create`. Clients without form elicitation (or stateless 2025 HTTP) fall back to `confirm` / `acknowledge_risk` arguments. |
| Resources | `unraid://schema` (the vendored GraphQL SDL this package was built against), `unraid://health` (the system-health rollup as JSON), `unraid://doctor` (the connection self-test as JSON), and `unraid://live/history` (the last hour of recorded CPU, memory, and network history when `MCP_METRICS_HISTORY=true`, or a hint on how to turn it on). |
| Live resources | Subscribe to `unraid://live/parity`, `unraid://live/docker-stats`, `unraid://live/metrics`, `unraid://live/ups`, `unraid://live/array`, and `unraid://live/notifications` for updates pushed over the Unraid API's WebSocket, or to `unraid://logs/{path}` to follow a log file — delivered via `subscriptions/listen` (`2026-07-28` STDIO and HTTP) or `resources/subscribe` (`2025-*` STDIO and `MCP_HTTP_SESSIONS=true`). |
| Prompts | Four guided workflows: `triage-array-problem`, `find-resource-hog`, `safe-container-update` (takes an optional `container` argument), and `health-report`. |
| Structured output | `system_health`, `system_metrics`, `array_status`, and `docker_container_list` declare typed `outputSchema` contracts (covering subsystems/severities, metrics/time, array capacity/parity/disk rows, container metadata, and `data_age_ms` where cached) and return `structuredContent` alongside the human-readable text in both response formats. |
| Complete annotations | Every tool declares `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`, and a registry test enforces it. |

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `UNRAID_API_URL` | yes | | Full Unraid GraphQL endpoint, including `/graphql`. From a container, use the server's LAN address, never `localhost`; see [step 4](#4-fill-in-the-template) of running it on Unraid. |
| `UNRAID_API_KEY` | yes | | API key from Quick start step 1. |
| `MCP_TRANSPORT` | no | `stdio` (`http` in the Docker image) | `stdio` (local clients) or `http` (remote clients). |
| `MCP_HTTP_PORT` | no | `3000` | Port for the `http` transport. The Unraid template maps the container's port 3000 to port 3737 on the server. |
| `MCP_HTTP_HOST` | no | `127.0.0.1` (`0.0.0.0` in the Docker image) | Bind address for the `http` transport. |
| `MCP_HTTP_ALLOWED_HOSTS` | no | | Comma-separated `Host` allow-list; turns on DNS-rebinding protection. The host of `MCP_PUBLIC_URL` is added to it automatically. |
| `MCP_PUBLIC_URL` | no | | The public address your clients use for the MCP endpoint, such as `https://mcp.example.com/mcp` or `https://mcp.example.com:8443/mcp`. It must be `https`, with the path `/mcp` (a trailing slash is accepted) at the host root (no prefix such as `/unraid/mcp`) and no username, password, query string, or fragment; otherwise the server refuses to start. When `MCP_HTTP_ALLOWED_HOSTS` is set, this URL's host name (without any port) is added to that allow-list, so that host is then accepted on any port. Setting it alone leaves the allow-list off. |
| `UNRAID_ALLOW_SELF_SIGNED` | no | `false` | Set `true` only for a self-signed TLS certificate on the LAN. |
| `MCP_READ_ONLY` | no | `false` | Set `true` to register only the read-only tools. |
| `MCP_METRICS_HISTORY` | no | `false` | Set `true` to record CPU, memory, and network history in memory (30-second min/avg/max buckets, 24 hours, cleared on restart) for `metrics_history` and `unraid://live/history`. Keeps one WebSocket open to the server. |
| `MCP_HTTP_BEARER_TOKEN` | http | | Required for the `http` transport: clients must send `Authorization: Bearer <token>`. It must be at least 32 characters, with no leading or trailing whitespace, or the server refuses to start in `http` mode; generate one with `openssl rand -hex 32`. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | no | `false` | Explicit opt-in to run the `http` transport with no auth (trusted networks only). Has no effect while `MCP_HTTP_BEARER_TOKEN` is set: a token that is set is always enforced, and the 32-character minimum still applies. |
| `LOG_LEVEL` | no | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`. |
| `UNRAID_SSH_HOST` | no | | Turns on every tool marked SSH above, plus the SSH fallback for `docker_stats`. Requires a password or key path; without either, the server refuses to start. |
| `UNRAID_SSH_PORT` | no | `22` | SSH port. |
| `UNRAID_SSH_USER` | no | `root` | SSH user. Unraid administration is normally done as `root`. |
| `UNRAID_SSH_PASSWORD` | no | | SSH password. Prefer `UNRAID_SSH_KEY_PATH` where you can. |
| `UNRAID_SSH_KEY_PATH` | no | | Path to an SSH private key file, readable by the MCP server process (user ID 1000 in the Docker image). |
| `UNRAID_SSH_IDLE_SECONDS` | no | `90` | Idle seconds before the persistent SSH connection closes (it reconnects when next needed). |
| `MCP_HTTP_SESSIONS` | no | `false` | Set `true` to enable stateful HTTP sessions (`mcp-session-id`, `GET` SSE, `DELETE`) for 2025-era HTTP clients alongside stateless `2026-07-28`. Without it, `/mcp` serves only `POST`. |
| `MCP_DATA_DIR` | no | `/data/server` in the Docker image | Set by the Docker image; the server itself doesn't read it in this release. On start, the container creates this folder inside `/data` and gives it to the server's user (uid 1000) for the server's data, and nothing is stored there yet. It must stay a folder inside `/data`; see [Docker](#docker-http-transport). |

A variable that is empty or only whitespace counts as unset: its default applies, and a required one stops startup as if it were missing. See [`.env.example`](.env.example) for a copy-paste template.

## Remote HTTP transport

For remote or hosted clients, run over Streamable HTTP instead of stdio:

```bash
export MCP_HTTP_BEARER_TOKEN="$(openssl rand -hex 32)"
echo "$MCP_HTTP_BEARER_TOKEN"
MCP_TRANSPORT=http \
UNRAID_API_URL=https://tower.local/graphql \
UNRAID_API_KEY=your-api-key \
npx -y better-unraid-mcp@latest
```

The MCP endpoint is then `POST http://host:3000/mcp`, and every MCP request must carry the token. The `echo` line prints it before the server starts: give that value to your client, and set `MCP_HTTP_BEARER_TOKEN` to the same value in the shell you run curl from. Answers come back as an SSE stream (`text/event-stream`), so the `Accept` header lists it alongside `application/json`:

```bash
curl -X POST http://host:3000/mcp \
  -H "Authorization: Bearer $MCP_HTTP_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

By default the HTTP endpoint runs statelessly: `2026-07-28` clients negotiate via `server/discover` and get full support for in-band `input_required` confirmations, SSE progress notifications, and `subscriptions/listen` resource streams with no `mcp-session-id`, while 2025-era requests are handled statelessly per POST. Set `MCP_HTTP_SESSIONS=true` when 2025-era HTTP clients need stateful sessions (`mcp-session-id`, server-to-client `elicitation/create` / `resources/subscribe` over `GET` SSE, and `DELETE` teardown, with 5-minute idle expiry); stateless `2026-07-28` traffic continues to be served on the same `/mcp` endpoint without creating sessions.

On the stateless endpoint, every successful answer to a request is an SSE stream. While a tool call runs, the server writes a `: keepalive` comment every 25 seconds (every 15 seconds on session-mode streams) until the result is sent or the client disconnects, so a reverse proxy that closes quiet connections doesn't cut off slow calls such as `user_script_run`, `shell_exec`, or `flash_backup`. Requests refused before they reach a handler (authentication, Host, method, media type, protocol version, missing `_meta`, unknown method) get a JSON error body with their HTTP status. An error raised while handling a request, such as an unknown tool name, arrives inside the SSE stream with status 200, like any other answer. If the connection drops after the first keep-alive, an SDK client reports the call as a timeout at its own request timeout rather than as an immediate error.

The server **refuses to start** in HTTP mode without `MCP_HTTP_BEARER_TOKEN`, or with one shorter than 32 characters or with leading or trailing whitespace. To run an open endpoint on a trusted network on purpose, leave the token unset and set `MCP_HTTP_ALLOW_UNAUTHENTICATED=true`, and the server logs a warning at startup.

`/mcp` answers a method it doesn't serve with 405 Method Not Allowed and an `Allow` header (`POST`, or `POST, GET, DELETE` with `MCP_HTTP_SESSIONS=true`) before it checks the `Host` header or the token. Without sessions, a client probing `GET /mcp` for an event stream learns from the 405 that there isn't one. Any other path gets 404, except the health endpoint.

With a token set, requests that reach the token check get these answers. The `Bearer` scheme is accepted in any letter case, and the token comparison is constant-time.

- No `Authorization` header: 401 with `WWW-Authenticate: Bearer`, even from an address that is being throttled. It never counts toward the limit below.
- A wrong token, another scheme, or a malformed header: 401, counted against the connecting address. After 10 of these from one address in a 60-second window, further ones from that address get 429 Too Many Requests with a `Retry-After` header until the window ends.
- The valid token: never limited, even from an address that is getting 429s.

The limit is keyed on the address that connects to the server, so behind a reverse proxy it is the proxy's address; `X-Forwarded-For` is never used for limiting. Failed sign-ins are logged at `warn` level: one line for the first failure from an address in each window, then a summary of the missing, invalid, and throttled counts after the window ends. The first-failure line gives the address, whether the credential was missing or invalid, and the first 256 characters of any `X-Forwarded-For` value, marked unverified; a longer header loses its rightmost entries, the ones your proxy appended. At most 1024 addresses are tracked at once; past that, the window that started earliest is summarised early and dropped, so an address can be logged again, and its count starts over, within 60 seconds. The token and the `Authorization` header are never logged.

`GET /healthz` answers 200 with `{"status":"ok"}`, and `HEAD /healthz` sends the same headers with no body, for health checks. It needs no token, skips the `Host` allow-list, makes no call to Unraid, and logs nothing per request; other methods get 405. A 200 shows that the HTTP listener is up, not that Unraid is reachable.

> [!WARNING]
> Every request uses your privileged Unraid API key upstream. The server binds to localhost by default. To expose it further (including to cloud clients such as Claude's custom connectors; see [Connect from cloud clients](#connect-from-cloud-clients)), put TLS in front with a reverse proxy or a tunnel and set `MCP_HTTP_ALLOWED_HOSTS` for DNS-rebinding protection. Never expose the endpoint unauthenticated to an untrusted network.

### Docker (HTTP transport)

The image runs the HTTP transport by default (`MCP_TRANSPORT=http`, bound to `0.0.0.0:3000` inside the container) and, like the CLI, refuses to start without an `MCP_HTTP_BEARER_TOKEN` of at least 32 characters, unless the token is unset and `MCP_HTTP_ALLOW_UNAUTHENTICATED=true`:

```yaml
services:
  better-unraid-mcp:
    image: ghcr.io/mswdev/better-unraid-mcp:latest
    ports: ["127.0.0.1:3000:3000"]
    volumes: ["./better-unraid-mcp:/data"]
    environment:
      UNRAID_API_URL: https://tower.local/graphql
      UNRAID_API_KEY: ${UNRAID_API_KEY}
      MCP_HTTP_BEARER_TOKEN: ${MCP_HTTP_BEARER_TOKEN}
      MCP_HTTP_ALLOWED_HOSTS: localhost,mcp.example.com   # DNS-rebinding protection
      # UNRAID_SSH_HOST / UNRAID_SSH_PASSWORD for host tools; MCP_HTTP_SESSIONS=true for subscriptions/elicitation
    restart: unless-stopped
```

Point your client at `http://<host>:3000/mcp` with `Authorization: Bearer <token>`, and put TLS in front before it leaves the LAN. Every release publishes multi-arch (amd64/arm64) images.

The image's health check requests `GET /healthz` inside the container, on `MCP_HTTP_PORT` at the address the server binds (`127.0.0.1` when `MCP_HTTP_HOST` is `0.0.0.0`, `::` or blank). It ignores proxy variables such as `http_proxy`, and treats whitespace-only values as unset, as the server does. That endpoint needs no token and skips the `Host` allow-list, so the container reports healthy with `MCP_HTTP_ALLOWED_HOSTS` set or with `MCP_HTTP_ALLOW_UNAUTHENTICATED=true`, and the checks add no failed sign-ins to the log. In stdio mode, which has no listener, the check passes without contacting anything.

Map `/data` to a host folder (on Unraid, a folder under appdata) so its contents survive container updates; without a mapping it lives in the container and is lost when the container is recreated. The image sets `MCP_DATA_DIR=/data/server` as the server's data directory. The server stores nothing there yet. `MCP_DATA_DIR` must be a folder inside `/data`, written as an absolute path without links, empty parts, `.` or `..`. It may not be `/data` itself, a hidden folder directly in `/data` (such as `/data/.tailscale_state`) or anything under one, or the folder `TAILSCALE_STATE_DIR` names, a folder inside it or a folder containing it. Otherwise the container refuses to start before it creates any folder or gives anything to the server, so a link left in the mapped folder, such as a `/data/server` that points to `/data/.tailscale_state` or `/etc`, can neither make the container give that folder to the server nor make it create folders where the link leads.

On every start the container keeps the folder mapped at `/data` itself, not its contents, owned by root and writable only by root. With Unraid's Tailscale option on, root keeps Tailscale's state in `/data/.tailscale_state`, and anyone who can write to `/data` could rename or replace that folder. So if the mapped folder is not owned by `root:root` (it belongs to another user, such as uid 1000, or to root with another group) or is writable by group or others, such as mode 0777, the container changes it to `root:root` and removes the group and other write permission (0777 becomes 0755). A folder that is already `root:root` and writable only by root is left alone. ACLs on the mapped folder are not removed. If the Tailscale state folder in `/data`, or the one `TAILSCALE_STATE_DIR` names, is not owned by root or is writable by anyone but root (for example through an inherited ACL, or because uid 1000 created it), the container refuses to start. State the hook keeps elsewhere is not checked.

The container starts as root for two reasons. Unraid's Tailscale option runs a hook that must start as root; with that option on, `tailscaled` keeps running as root beside the server. And the entrypoint needs root to secure `/data`, to create `MCP_DATA_DIR` if it is missing, and to give that one directory, not its contents or its parent, to the unprivileged `node` user (uid 1000). It then runs the server as `node`. The application files under `/app` belong to root, so the server can read and run them but not change them. `docker run --user <uid>:<gid>` with a non-root uid still works: the server runs as that user, and the entrypoint changes nothing, neither `/data` nor the data directory, and checks neither `MCP_DATA_DIR` nor the Tailscale state folder, so keep the mapped `/data` folder root-owned and not writable by that user yourself. With a non-root uid, Unraid's Tailscale option does not start, because its hook needs root. With `--user 0` or `--user root` the entrypoint behaves as it does by default and still runs the server as `node`.

The default root start needs three of Docker's default capabilities: `SETUID` and `SETGID` to switch to `node`, and `CHOWN` when the mapped `/data` or `MCP_DATA_DIR` has the wrong owner. With `cap_drop: [ALL]`, either add back `cap_add: [CHOWN, SETUID, SETGID]`, or run with `user: "1000:1000"`. With `user`, the entrypoint neither secures `/data` nor hands over `MCP_DATA_DIR`, so keep the mapped folder root-owned yourself, and Unraid's Tailscale option does not start.

Once the server has logged that it is ready, `docker stop`'s SIGTERM makes it answer new tool calls with an error saying it is shutting down, wait for running calls to finish and their results to be sent, close its connections and exit 0, all within 5 seconds and so inside Docker's default 10-second grace period. A call still running after 5 seconds is cut off, and the server exits 1.

To run the image as a local stdio server instead, set `MCP_TRANSPORT=stdio` and keep stdin open with `-i`. Stdio mode needs no bearer token:

```bash
docker run -i --rm \
  -e MCP_TRANSPORT=stdio \
  -e UNRAID_API_URL=https://tower.local/graphql \
  -e UNRAID_API_KEY=your-api-key \
  ghcr.io/mswdev/better-unraid-mcp:latest
```

## Security

The Unraid API key controls your server. Give it the least privilege you need, keep it only in environment variables or your client's secret store, and never commit it to version control.

### Before you expose it to the internet

Anyone who can reach the server's address and has the bearer token can use every tool it offers, with your API key's permissions. With full control on (**Read-only mode** `false`, the template's default) and an ADMIN key, that includes stopping the array, removing containers, and installing plugins, which run code as root on the server. With the SSH fields filled in, it also includes running any command on the server as the SSH user (`root` by default), reading any file there, and rebooting the server. The confirmation gates stop accidents, not someone who has the token: a client can send `confirm: true` itself.

These settings limit what an exposed server can do:

- **Read-only mode** (`MCP_READ_ONLY=true`): the tools that can change the server aren't offered at all.
- **A VIEWER API key**: Unraid gives this role read access only. Unraid API versions before 4.37.4 still let a read-only key write notifications and change the UPS shutdown settings. The first line the [doctor](#3-verify-your-setup) prints shows your API version.
- **Empty SSH fields**: no host tools and no shell.
- **A strong bearer token**: generate it with `openssl rand -hex 32` and use it for this server only. The server refuses a token shorter than 32 characters.
- **Authentication left on**: never set `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` on a server the internet can reach. The Unraid template has no field for it.
- **HTTPS in front**: the server itself speaks plain HTTP, so without HTTPS the token can be read on its way. Put HTTPS in front of the server before it leaves your LAN; see [Connect from cloud clients](#connect-from-cloud-clients).

Failed sign-ins are logged at `warn` level, so the default `info` log level includes them: one line for the first failure from an address in each 60-second window, then a summary ([Remote HTTP transport](#remote-http-transport) has the details). On Unraid, read them on the **Docker** tab: click the container's icon and choose **Logs**. Elsewhere, run `docker logs` with the container's name. Behind a reverse proxy or a tunnel, the logged address is the proxy's or the tunnel's; the first-failure line also shows the first 256 characters of any `X-Forwarded-For` value, marked unverified.

Unraid saves every value you enter in the template, including the API key, the bearer token and the SSH password, in the template file on the flash drive (`/boot/config/plugins/dockerMan/templates-user/my-Better-Unraid-MCP.xml`), so a copy of the flash drive holds them too.

With Unraid's **Use Tailscale** option on, keep Tailscale's state folder directly inside the appdata folder, as the template does (`/data/.tailscale_state`), never inside the `server` sub-folder. That sub-folder belongs to the server's user, so the container refuses to start with Tailscale's state there.

## FAQ

### What is an Unraid MCP server?

The Model Context Protocol (MCP) is the standard AI clients use to call outside tools. An Unraid MCP server exposes your Unraid server's status and controls as MCP tools, so an assistant such as Claude, Codex, or Gemini CLI can check the array, read a log, or restart a container when you ask. Better Unraid MCP provides 67 of those tools.

### Is there an official Unraid MCP server?

Not as of November 2026: neither Unraid OS nor its API includes an MCP server. Better Unraid MCP is an independent, MIT-licensed community project and isn't affiliated with Unraid or Lime Technology. It talks to the official GraphQL API that ships with Unraid.

### Which Unraid versions does it support?

Unraid 7.2 or newer, where the GraphQL API is built into the OS. Three Docker tools (`docker_container_remove`, `docker_container_update`, and `docker_autostart_set`) need Unraid 7.3 or newer.

### Do I have to install anything on my Unraid server?

Not if you run it on your own computer: `npx` starts the MCP server there, and it reaches Unraid over the network with an API key. If you want it running on the server itself, started with the array, and reachable from your other computers, or from cloud clients once HTTPS is in front of it, install the container on the Unraid server instead and turn on its **Autostart**; see [Run it on your Unraid server](#run-it-on-your-unraid-server). The same Docker image also runs on any other Docker host; see [Docker](#docker-http-transport).

### Which AI clients does it work with?

MCP clients that can start a local server, and clients that let you set a fixed `Authorization: Bearer` header for a remote server ([Remote HTTP transport](#remote-http-transport) describes what the server expects). [Add the server to your MCP client](#2-add-the-server-to-your-mcp-client) has steps for Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity, Grok Build and Grok Bot. Cloud clients need a public HTTPS address; [Connect from cloud clients](#connect-from-cloud-clients) covers Claude's custom connectors. ChatGPT on the web and the Gemini app can't connect in this release, because the only sign-in their documentation describes for a custom server is OAuth, which this release doesn't offer.

### Can I keep it read-only?

Yes. Set `MCP_READ_ONLY=true` and use a VIEWER-role API key, and nothing in the server can change your machine; see the [cautious quickstart](#cautious-quickstart-read-only). With writes enabled, every destructive tool refuses to run without `confirm: true`, and the riskiest ones also need `acknowledge_risk: true`.

### Does the AI get SSH or root access to my server?

Not over SSH unless you turn it on. By default the server only calls the Unraid GraphQL API, with whatever permissions your API key has; with an ADMIN key and full control, that includes installing plugins, which run code as root (see [Security](#security)). SSH is optional: setting `UNRAID_SSH_HOST` turns on the tools marked SSH in the [tool list](#tools), such as ZFS, SMART reports, flash backup, User Scripts, file reads, and one-off commands.

## Development

```bash
git clone https://github.com/mswdev/better-unraid-mcp.git
cd better-unraid-mcp
npm install
npm run build      # or: npm run dev
```

Run the quality gate before every commit (`npm run test:coverage` also enforces the coverage threshold that CI checks):

```bash
npm run typecheck && npm run build && npm test && npm run lint
```

To contribute, branch off `develop`, keep one logical change per commit (conventional commits), and open a draft PR into `develop`. Never hand-edit the vendored schema (`schema/unraid.graphql`) or the generated types (`src/types/unraid/**`); refresh them with `npm run schema:update` and `npm run generate`.

## License

[MIT](LICENSE)
