# Pi Grok Tether

Use [Grok Build](https://docs.x.ai/build/overview) or the [legacy Cursor CLI](https://cursor.com/docs/cli/installation) from [Pi](https://pi.dev/) over ACP.
Each backend uses its own CLI login and model catalog; the Cursor backend supports existing work accounts without requiring account unification.
Pi can execute its own tools over a local MCP bridge, while each backend keeps its own agent session, instructions, and native tools.

## Run with Nix

The flake provides both `grok-build` and `cursor-cli` from its pinned nixpkgs input; no separate CLI installation is needed.

```sh
nix run . -- --model grok-tether/default    # Then /grok-login in Pi
nix run . -- --model cursor-tether/default  # Then /cursor-login in Pi
nix run .#smoke                            # One live Grok text turn; may use quota
```

The live smoke uses a temporary working directory and separate Pi configuration, with Pi tools disabled.
It uses your normal Grok credentials and settings; Grok may keep records of the request.
The interactive command uses your normal Pi and Grok configuration in your current directory.

Run `nix flake check` for typechecking, unit tests, and an end-to-end Pi tool call against a local fixture for each backend.
The checks do not require either account.

## Use an existing Pi installation

Requires Pi 1.6, Node.js 22 (22.12 or later) or 24 or later, and `grok` or `cursor-agent` on `PATH`.

```sh
npm ci
pi -e ./extensions/index.ts --model grok-tether/default
```

- Grok: `/grok-login`, `/grok-status`, `/grok-tether models refresh`.
- Cursor: `/cursor-login`, `/cursor-status`, `/cursor-tether models refresh`.

Use `/model` to switch between both providers in the same Pi session.
Each provider's `default` entry keeps the CLI's current model; explicitly selecting a model uses the account's advertised choices.
Cursor keeps its advertised configuration for the selected model, including its default reasoning and speed settings unless it exposes them as separate ACP controls.
For terminal sign-in, use `nix run .#grok -- login` or `nix run .#cursor -- login`.
Authentication stays with the corresponding CLI.

## Permissions and limits

- Both backends default to prompting; under the default `prompt` policy, the Cursor backend also requests Ask mode before sending a prompt.
- Enabled Pi tools are exposed as `pi_<tool>` and execute in Pi.
  Disable the bridge per backend with `/grok-tether pi-tools off` or `/cursor-tether pi-tools off`.
- Review [the security boundary](SECURITY.md) before changing permissions.
- Unavailable token and cost data are not estimates.
  Pi session instructions are sent as context, not as a replacement for Grok's system instructions.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for attribution and upstream revisions.
