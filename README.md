# xiq-se-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server for **ExtremeCloud IQ – Site Engine (XIQ-SE)**. Ask Claude
about your network in plain language: _"Which devices are offline?"_, _"Which firmware runs on the access switches?"_,
_"Where is this MAC address connected?"_

> **Not affiliated with Extreme Networks.** Early version (0.3). Read-only unless you allow changes.

## What you can ask

**Read only** (the default):

- _"Which devices are offline?"_
- _"Which firmware runs on the switches in site HQ?"_
- _"Which VLANs are on the switch at 192.0.2.10?"_
- _"Where is MAC 00:00:5E:00:53:01 connected?"_
- _"Is anything waiting to be enforced on the NAC engines?"_
- _"Audit the switches in site HQ."_
- _"Check the inventory against my CSV list."_

**With changes allowed** (you see a plan and approve it first):

- _"Add MAC 00:00:5E:00:53:01 to the end-system group Printers and reauthenticate it."_
- _"Rediscover 192.0.2.10, then archive its configuration."_
- _"Add the VLANs and I-SIDs from this spreadsheet to the Service Definition Campus."_
- _"Create a Policy Domain Lab with a Guest role that allows only DHCP, DNS and web."_
- _"Run the workflow /Workflows/My Report for 192.0.2.10."_ (only [workflows you marked](docs/HOW-IT-WORKS.md#workflows))

What each of these can and cannot do: [How it works](docs/HOW-IT-WORKS.md).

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

- An account that may use the NBI, preferably read-only:
  - an OAuth client (_Administration → Client API Access_), or
  - a username and password.
- For a read-only account, an authorization group with the _Northbound Interface Read Access_ capability of each area
  (general, Access Control, Administration, Inventory, Network, Policy, Workflows). This set worked in our tests; whether
  all seven are needed was not tested. The built-in `XIQ-Monitor` and `XIQ-Observer` groups are not enough. Step by step:
  [A read-only account in XIQ-SE](docs/INSTALL.md#a-read-only-account-in-xiq-se).
- XIQ-SE filters results by the account's role, so an empty list can mean missing permissions.
- Tested with XIQ-SE 26.11 (OAuth login was checked on 26.02).

## Safety in short

- **Read-only by default.** Changes need the _Allow changes_ switch, and each one is planned first and then needs your
  approval. A change to a Service Definition is only written to the XIQ-SE database: you push it to the switches yourself
  (_Configure Device_). Saving a Policy Domain acts at once on Fabric switches, when NAC authenticates a user.
- **It never deploys to your switches**, except through workflows you mark for it in XIQ-SE (a workflow can do anything).
  It does not enforce and does not push configuration: you deploy in the XIQ-SE GUI (_Configure Device_ → _Enforce
  Preview_ shows what will change and lets you pick the parts). Some changes still act at once, e.g. saving a Policy
  Domain, end-system groups and reauthentication in NAC, or archiving a Fabric Engine configuration, so read each plan.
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
