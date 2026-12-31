# Shared resource permissions

Run `ov acl get "$uri"` for a shared resource under `viking://resources/`. Reading the full ACL requires `manage` permission on the resource, which account admins have by default. If ACLs are disabled or access is denied, report that and stop. Distinguish direct, inherited and effective grants.

When a permission change targets a user or group, use a confirmed ID such as `user:bob` or `group:editors`. If the ID is missing or ambiguous, ask the user for the exact ID and wait for their reply before changing permissions.

Choose one operation matching the request:

- **Grant or change one principal** — `ov acl grant "$uri" --principal user:bob --level read` replaces Bob's direct level and preserves other entries. If Bob already has `write` or `manage`, a request to let him read is satisfied. Only downgrade on an explicit request.
- **Remove one direct grant** — `ov acl revoke "$uri" --principal user:bob`. Inherited, group or wildcard access may remain.
- **Change inheritance** — `ov acl set "$uri" --acl-mode restricted` keeps direct entries and excludes inherited grants. Use `inherit` to include parent grants.
- **Replace direct grants** — `ov acl set "$uri" --entry user:bob=read --entry group:editors=write` replaces the entire direct list. Use only when the full desired list is known.
- **Reset permissions** — `ov acl rm "$uri"` clears direct grants and restores inheritance. The resource remains in place.

After a change, run `ov acl get "$uri"` again to verify the result. A direct `read` grant alone cannot establish read-only access. Group, wildcard or administrative rights may grant more. If the request is ambiguous about replacing grants or resetting inheritance, clarify before changing permissions.
