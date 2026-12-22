# Changelog

## Unreleased

- `audit_devices`: inventory checks of all or filtered devices (site, location, device type), also against a list of
  expected values.
- The server never deploys to switches: custom mutations mode also refuses operations whose names start with `configure`
  or `enforce`.
- `search_api` finds the NAC Enforce Preview queries from words such as "waiting" or "pending".

## 0.2.0 - 2026-12-22

- Service Definition changes in `plan_change`: add or remove a VLAN, `add_service_definition_rows` (creates definitions,
  applications, VLANs and L2 services from rows, in steps), `remove_l2_service_from_service_definition`. Removing a VLAN
  that an L2 service uses is refused. Results remind you that the change is in the XIQ-SE database only and must be pushed
  to the switches in the GUI.
- Custom mutations mode, a DANGER ZONE supported only with Claude Code (`plan_custom_mutation`, per profile, off by default; `profile modify --custom-mutations on|off`).
  Removals, `REPLACE`, literal values, `Json` and secret fields are refused.
- `plan_change` / `apply_change` can run a change in several steps and report how far it got.

## 0.1.0 - 2026-12-21

First release: generic tools (`search_api`, `describe_type`, `run_query`), write mode with five changes, profiles,
Claude Desktop bundle.
