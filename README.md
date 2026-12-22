# xiq-se-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server for **ExtremeCloud IQ – Site Engine (XIQ-SE)**. Ask Claude
about your network in plain language: _"Which devices are offline?"_, _"Which firmware runs on the access switches?"_,
_"Where is this MAC address connected?"_

> **Not affiliated with Extreme Networks.** Early version (0.2). Read-only unless you allow changes.

## Install in Claude Desktop

1. Download the `.mcpb` file from the [latest release](https://github.com/bspiewa/xiq-se-mcp/releases/latest). You do
   not need Node.js.
2. Open the file with Claude Desktop, or drag it into _Settings → Extensions_.
3. In the extension settings, fill in:
   - **XIQ-SE host**: hostname or IP address, without `https://`,
   - **OAuth client ID** and **client secret** (recommended), or **username** and **password**.
4. **macOS:** allow Claude in _System Settings → Privacy & Security → Local Network_, then restart Claude Desktop.
   Without this the server cannot reach an XIQ-SE on your local network.
5. Ask: _"Check the connection to XIQ-SE."_

The secret is kept in the OS keychain. The bundle is tested on macOS; Windows and Linux builds are included but not
tried yet.

## What you need in XIQ-SE

- An account with the _Northbound API → Northbound Interface_ capability, preferably read-only:
  - an OAuth client (_Administration → Client API Access_), or
  - a username and password.
- XIQ-SE filters results by the account's role, so an empty list can mean missing permissions.
- Tested with XIQ-SE 26.11 (OAuth login was checked on 26.02).

## Safety in short

- **Read-only by default.** Changes need the _Allow changes_ switch, and each one is planned first and then needs your
  approval. A change to a Service Definition is only written to the XIQ-SE database: you push it to the switches yourself
  (_Configure Device_).
- **The assistant cannot write its own changes.** The only exception is the **DANGER ZONE** _custom mutations_ mode, off by
  default, supported only with Claude Code and not offered in the Claude Desktop form (see
  [How it works](docs/HOW-IT-WORKS.md)). Even there removals are refused and you approve each change.
- **TLS certificate verification is off by default**, because XIQ-SE usually has a self-signed certificate. On a network
  you do not control, set a CA certificate.
- **Results go to your AI model provider.** Secret fields are filtered out, but the filter cannot catch every password
  written in free text.

More in [SECURITY.md](SECURITY.md).

## More documentation

- [Advanced installation](docs/INSTALL.md): several XIQ-SE instances, JSON configuration, Claude Code, build from source
- [How it works](docs/HOW-IT-WORKS.md): tools, architecture, making changes
- [Development](docs/DEVELOPMENT.md): tests and search evaluation
- [Design decisions and roadmap](docs/DESIGN.md)

## License

MIT. XIQ-SE and ExtremeCloud IQ are trademarks of Extreme Networks, Inc.
