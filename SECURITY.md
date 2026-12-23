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
- **The server never deploys to switches, with one exception:** a workflow marked in XIQ-SE with
  the variable `mcpEnabled` = `true` can be started (`run_workflow`), and a workflow can do anything, including changing
  switches. The server cannot check it. Without a marked workflow, even in write mode it only changes the XIQ-SE database; it does not enforce, and it
  does not call `configureDevice` or the `enforce*` operations (custom mutations mode refuses them by name). You deploy in the XIQ-SE
  GUI, where _Enforce Preview_ shows the current and the target state and lets you choose what to deploy. Write mode can still change
  what XIQ-SE will deploy next time, and some changes act at once (end-system groups and reauthentication in NAC), so read each plan.
  Policy domains: the same rule (no enforce). Saving a policy domain changes the behaviour of Fabric switches, because they turn it into
  dynamic ACLs when NAC authenticates a user; for EXOS switches only your own Enforce changes the switch.
- **Changes** are possible only in profiles with write mode. Read the plan in the chat before you approve
  `apply_change`: the permission prompt shows only a token.
- **The audit log** (`~/.xiq-se-mcp/audit-<profile>.jsonl`) holds queries and their variables, which can include
  customer data such as MAC addresses and user names. It is not rotated or deleted automatically.
