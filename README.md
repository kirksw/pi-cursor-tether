# Pi Cursor Tether

Use your Cursor subscription from [Pi](https://pi.dev/) through the official [Cursor Agent CLI's ACP interface](https://cursor.com/docs/cli/acp).
Pi shows Cursor models in its model picker and can execute its own tools on Cursor's behalf over a local MCP bridge.
Cursor keeps its own agent session, system instructions, and native tools; this is not a raw model API or a way to make Pi the sole tool executor.

## Try it with Nix

Run the typecheck, unit tests, and an end-to-end Pi tool call against a local ACP fixture.
This does not require the Cursor CLI or a Cursor account.

```sh
nix flake check
```

For live testing, install the [Cursor Agent CLI](https://cursor.com/docs/cli/installation), make sure `cursor-agent` is on `PATH`, and run `cursor-agent login`.

```sh
nix run .#smoke  # One live text-only turn; may use subscription quota
nix run . -- --model cursor-tether/default
```

The live smoke uses a temporary working directory and separate Pi configuration, requests Ask mode, and disables Pi tools.
It uses your normal Cursor CLI installation and login; Cursor may keep records of the request.
The interactive command uses your normal Pi and Cursor configuration and runs in your current directory.

## Use an existing Pi installation

Requires Pi 1.6 and either Node.js 22 (22.12 or later) or Node.js 24 or later.

```sh
npm ci
pi -e ./extensions/index.ts --model cursor-tether/default
```

Run `npm run check` and `npm run test:e2e` for the offline checks without Nix.

Open `/model` to discover models available to your Cursor account, or run `/cursor-tether models refresh`.
Use `/cursor-tether doctor` to check CLI availability and login.
Authentication stays with the Cursor CLI; `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` from the process environment are also supported.

## Permissions and limits

- Fresh installs request Cursor Ask mode and use Cursor's prompting policy, not `--force`.
  Ask mode is not a sandbox; Cursor's native operations do not pass through Pi's tool hooks.
- Enabled Pi tools are exposed to Cursor as `pi_<tool>` and execute in Pi.
  Set `/cursor-tether pi-tools off` to disable the bridge.
- Use `/cursor-tether mode agent` to opt into Cursor Agent mode.
  Review [the security boundary](SECURITY.md) before enabling write-capable modes or changing permission settings.
- Cursor may omit token and cost data; unavailable values are not estimates.
  Pi session instructions are sent as context, not as a replacement for Cursor's system instructions.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for attribution and upstream revisions.
