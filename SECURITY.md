# Security boundary

Pi extensions run with Pi's permissions.
This extension starts the selected CLI, Grok Build or Cursor Agent, with the calling user's environment in the active workspace.
The selected backend governs its native shell, filesystem, web, rules, plugins, and configured MCP operations, not Pi.
The tether does not provide an OS sandbox.
Use an isolated workspace and appropriate backend permissions for untrusted projects.
Cursor Ask mode is not a sandbox.

Use `/grok-tether permissions <policy>` to request a Grok permission policy:

- `prompt` (default): the tether requests neither automatic permission mode nor always-approve.
- `auto-review`: requests Grok's automatic permission mode.
- `full-access`: requests always-approve; Grok can run commands and modify files without confirmation.

For Cursor, `/cursor-tether permissions <policy>` selects Ask mode with no CLI override (`prompt`), `--auto-review`, or `--force` (`full-access`).
Both backends can apply their own rules to allow or deny an operation without a Pi prompt.

The Pi tool bridge uses a loopback listener with a random bearer token, validates Host and Origin, and checks inputs against the original tool schemas.
An enabled tool may be callable by the model without a separate confirmation unless Pi or an extension adds one.
The extension stores model and session metadata in separate directories for the two backends.
Each CLI manages its own transcripts and credentials separately.

Contact the maintainer privately to report a vulnerability; do not open a public issue about an unpatched vulnerability.
Do not include real credentials, private prompts, or repository contents.
