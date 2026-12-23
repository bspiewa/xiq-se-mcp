# Advanced installation

Most users only need the Claude Desktop bundle, see the [README](../README.md). This page covers running from source,
several XIQ-SE instances (profiles) and other MCP clients.

## Build from source

Needs Git and Node.js 20.18.1 or newer. The package is not on npm yet.

```bash
git clone https://github.com/bspiewa/xiq-se-mcp.git
```

```bash
cd xiq-se-mcp && npm install && npm run build
```

## A read-only account in XIQ-SE

The server is read-only by default. To have XIQ-SE enforce that as well, give it its own API client with read access
only:

1. _Administration → Users → Authorization Groups_: add a group (for example `MCP Read Only`) with these capabilities
   under _Northbound API_, and no _Read/Write_ ones:
   - _Northbound Interface Read Access_
   - _Access Control Northbound Interface Read Access_
   - _Administration Northbound Interface Read Access_
   - _Inventory Northbound Interface Read Access_
   - _Network Northbound Interface Read Access_
   - _Policy Northbound Interface Read Access_
   - _Workflows Northbound Interface Read Access_
2. _Administration → Client API Access_: add a client and select that group. Use a separate client: every profile that
   shares a client ID gets the same rights.
3. Add a profile with that client ID (below).

Tested on XIQ-SE 26.11:

- The built-in groups `XIQ-Monitor` and `XIQ-Observer` are **not** enough: the login works, but every query is refused
  with `Insufficient capabilities`.
- With the group above all areas can be read and changes are refused. Workflows reserved for _XIQ-SE Administrator_
  (`Onboard VSP` and `Gather Support Logs From Control Engines` in the test) are left out of the list without a message.
- Whether all seven capabilities are needed was not tested.

## Profiles (several XIQ-SE instances)

Add one profile per XIQ-SE instance. The client secret (or password) is **prompted for** and stored in the OS
credential store. Never pass it as an argument.

```bash
# OAuth client (Client ID + Client Secret); the secret is prompted for
node dist/index.js profile add lab --host xiqse.example.com --client-id <your-client-id>

# or username / password; the password is prompted for
node dist/index.js profile add lab --host xiqse.example.com --username <your-user-name>

node dist/index.js profile modify lab --mode write      # or read-only; also --host, --port, --ca-cert, ...
node dist/index.js profile modify lab --mode write --custom-mutations on   # let the assistant write mutations (see HOW-IT-WORKS)
node dist/index.js profile list
node dist/index.js profile test lab
node dist/index.js profile remove lab
```

`profile add` checks the login before saving (`--no-check` skips this). Other options: `--port` (default 8443),
`--ca-cert <pem>`, `--tls-verify`, `--enable-writes`, `--replace`.
Restart the MCP server after changing profiles.

Profile names are lowercase. The profiles file is `~/.xiq-se-mcp/profiles.json` (override with
`XIQSE_PROFILES_FILE`). It holds no secrets, and unknown keys are rejected.

**TLS:** XIQ-SE usually has a self-signed certificate, so verification is **off by default** and a warning is logged.
Use `--ca-cert` to verify against your own CA.

Environment variables: `XIQSE_LOG_LEVEL` (`debug`/`info`/`warn`/`error`, logs go to stderr), `XIQSE_TIMEOUT_MS`
(default 30000), `XIQSE_PROFILES_FILE`. A single-instance mode without a profiles file (`XIQSE_HOST` and related
variables) exists for CI and quick tests, see [docs/DESIGN.md](DESIGN.md) §7.

In the Claude Desktop bundle, leave **XIQ-SE host** empty to use these profiles. Profiles are created with the commands
above, so this needs the source build.

## Claude Desktop with JSON configuration

Add the server to `claude_desktop_config.json` (_Settings → Developer → Edit Config_) and restart Claude Desktop. It
uses the profiles above.

```json
{
  "mcpServers": {
    "xiq-se": {
      "command": "node",
      "args": ["/absolute/path/to/xiq-se-mcp/dist/index.js"]
    }
  }
}
```

For a single instance without profiles, add the settings as environment variables. **The secret is then stored in plain
text in this file**, so prefer the bundle or profiles.

```json
{
  "mcpServers": {
    "xiq-se": {
      "command": "node",
      "args": ["/absolute/path/to/xiq-se-mcp/dist/index.js"],
      "env": {
        "XIQSE_HOST": "xiqse.example.com",
        "XIQSE_CLIENT_ID": "your-client-id",
        "XIQSE_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

All variables are listed in [DESIGN.md](DESIGN.md) §7.

## Claude Code

```bash
claude mcp add xiq-se -- node /absolute/path/to/xiq-se-mcp/dist/index.js
```
