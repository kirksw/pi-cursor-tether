# Security boundary

Pi extensions run with Pi's permissions.
This extension also starts Cursor Agent with the calling user's environment in the active workspace.
Cursor's native shell, filesystem, web, rules, plugins, and configured MCP operations are governed by Cursor, not Pi.
Neither Ask mode nor the lack of ACP client filesystem and terminal callbacks provides an OS sandbox.
Use an isolated workspace and appropriate Cursor permissions for untrusted projects.

Use `/cursor-tether permissions <policy>` to select a Cursor permission policy:

- `prompt` (default): starts Cursor without a permission override.
- `auto-review`: starts Cursor with `--auto-review`.
- `full-access`: starts Cursor with `--force`; Cursor can run commands and modify files without confirmation.

No policy adds `--trust` or `--approve-mcps`.
Cursor can apply its own rules to allow or deny an operation without a Pi prompt.

The Pi tool bridge uses a loopback listener with a random bearer token, validates Host and Origin, and checks inputs against the original tool schemas.
An enabled tool may be callable by the model without a separate confirmation unless Pi or an extension adds one.
The extension stores model and session metadata, not Cursor credentials, under the Pi agent directory.
Cursor manages its own transcripts and credentials separately.

Contact the maintainer privately to report a vulnerability; do not open a public issue about an unpatched vulnerability.
Do not include real credentials, private prompts, or repository contents.
