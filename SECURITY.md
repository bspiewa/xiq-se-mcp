# Security policy

xiq-se-mcp is an unofficial project, provided as is, without warranty. It is not affiliated with Extreme Networks.

## Reporting a vulnerability

Please report it privately: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a
public issue. Include the version, how to reproduce the problem and what it exposes. Remove passwords, tokens,
addresses and any other customer data from what you send.

Only the latest version gets fixes. Problems in XIQ-SE itself should go to Extreme Networks.

## Before you use it

- **TLS certificate verification is off by default**, because XIQ-SE usually has a self-signed certificate. Anyone who
  can intercept the connection can then read your credentials and data, or alter the answers. Turn verification on with
  `--ca-cert <pem>` (or `--tls-verify` for a publicly trusted certificate), especially on networks you do not control.
- **Use an account with the least privileges** that does the job, and a read-only one unless you need changes.
- **The secret filter is a safety net, not a guarantee.** Secret fields are refused and known secret patterns are
  removed, but a password written in free text (CLI output, workflow results, descriptions) can reach the model.
- **Results go to your AI model provider.** Whatever a tool returns becomes part of the conversation.
- **Device data is untrusted.** Names and descriptions read from the network may contain text aimed at the model.
- **Custom mutations (DANGER ZONE, supported only with Claude Code)** (off by default, per profile) let the assistant write its own mutation. The server refuses removals,
  secrets and literal values, but checks only the form, not the effect: read the plan before you approve it.
- **Service Definition changes** are written to the XIQ-SE database only; nothing reaches the switches until you push it.
- **Changes** are possible only in profiles with write mode. Read the plan in the chat before you approve
  `apply_change`: the permission prompt shows only a token.
- **The audit log** (`~/.xiq-se-mcp/audit-<profile>.jsonl`) holds queries and their variables, which can include
  customer data such as MAC addresses and user names. It is not rotated or deleted automatically.
