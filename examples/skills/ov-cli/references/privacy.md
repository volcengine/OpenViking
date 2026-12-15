# Privacy credentials

Without `ov`, reuse an existing sealed reference only if the host supports it. If lookup or saving is unavailable, say so. Never read Privacy files to recover a secret.

## Find and use a field

For a field reference, run `reference` directly. If the target or field is unknown, discover it with `tree --references`. If the reference is unavailable, report that without opening the underlying files or retrieving the value.

```sh
ov privacy tree --category credential --references
ov -o json privacy reference credential "$target" "$field"
```

Use the complete `{{ov_privacy:...}}` reference returned by OpenViking. To give a trusted command access without displaying the value, pass the reference through `--env`. For example, to check the authenticated GitHub user:

```sh
OPENVIKING_PRIVACY_RUN_STRICT=1 ov privacy run --env GH_TOKEN="$reference" -- gh api user
```

The child receives the secret. The CLI masks matching values in stdout and stderr. Never use `resolve`, `get`, `version` or `activate` to inspect credentials. These commands can print plaintext.

For an explicitly requested public, non-sensitive value, `ov privacy resolve "$reference"` returns just that field. Only use it when the field is known to be safe to display. If unsure, keep the reference.

## Update selected fields

Use `--field` with a complete reference to a field in the current user's `credential` or `auto` category. Repeat `--field` to merge several fields. Never pass raw secrets or a bare URI as the value. If the reference is missing, ask the user to save the credential privately.

```sh
ov privacy upsert credential "$target" --field "${field:?}=${reference:?}" >/dev/null &&
  ov privacy reference credential "$target" "$field"
```

Use the destination reference going forward. The server may remove a temporary `auto` source after copying it. Avoid `--values-json` or `--values-file` alone for partial updates because they replace the entire target. A write without a reference can print existing secrets.
