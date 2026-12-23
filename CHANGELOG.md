# Changelog

## 0.3.0 - 2026-12-24

- `plan_change`: `run_workflow` starts a XIQ-SE workflow and returns its result, only for workflows that carry the variable
  `mcpEnabled` = `true` in XIQ-SE.
- `plan_change`: `edit_policy_domain` creates a policy domain and adds or modifies its VLANs, services, rules and roles,
  applied with one save.
- README: the capabilities a read-only account needs.

## 0.2.1 - 2026-12-23

- Fixed: renaming a VLAN with `add_service_definition_rows` no longer unbinds it from its VRF.
- Fixed: `list_profiles` no longer fails in clients that check the answer against the declared format
  (`customMutations` was missing from it).
- Removed the settings `outputDir` (`--output-dir`, `XIQSE_OUTPUT_DIR`) and `readOnlyWorkflows`
  (`XIQSE_READONLY_WORKFLOWS`): nothing used them. Existing profile files still load.
- `list_profiles` and `check_connection` show a profile switched back to read-only as read-only.
- A timeout while reading a large answer is reported as a timeout, not as a protocol error.
- Code cleanup: Service Definition changes are in one module; the search comparison script is gone.

## 0.2.0 - 2026-12-22

- `audit_devices`: inventory checks of all or filtered devices (site, location, device type), also against a list of
  expected values.
- The server never deploys to switches: custom mutations mode also refuses operations whose names start with `configure`
  or `enforce`.
- Custom mutations also refuse default values in variable declarations (they could carry a removal past the checks) and
  non-empty fields named `remove…` or `delete…`, and the value `RESET_ADD`.
- `audit_devices` paging no longer skips devices when a long page is cut to fit the answer.
- `search_api` finds the NAC Enforce Preview queries from words such as "waiting" or "pending".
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
