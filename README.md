# endjoy

A desktop workspace for coding agents. You keep your projects and conversations in one window and pick, for each message, which agent answers: Claude Code, Codex, OpenCode or Antigravity. Each agent keeps its own session, and when you switch, the new one is told what the others said.

endjoy doesn't ship any agent. It drives the command-line agents already installed on your computer, signed in with your own accounts.

## Install

Download the installer for your system from the [Releases](../../releases) page:

| System | File |
|---|---|
| Windows | `endjoy_<version>_x64-setup.exe` or the `.msi` |
| macOS, Apple Silicon | `endjoy_<version>_aarch64.dmg` |
| macOS, Intel | `endjoy_<version>_x64.dmg` |
| Linux x64 | `.deb`, `.rpm` or `.AppImage` |
| Linux arm64 | `.deb` or `.rpm`, from the next release on |

The installers aren't signed yet, so your system warns before the first start:

- **Windows:** SmartScreen says it protected your PC. Click "More info", then "Run anyway".
- **macOS:** after you drag the app to Applications, run `xattr -cr /Applications/endjoy.app` once. Otherwise macOS reports the app as damaged.
- **Linux AppImage:** `chmod +x endjoy_*.AppImage`, then run it.

Then install at least one agent and sign in to it from its own command line, for example `claude` or `codex`.

endjoy is built and tested on Linux. The Windows and macOS builds come from the same code, but they've had little use. The list of a project's running processes reads `/proc`, so it stays empty outside Linux, and running a command with project secrets uses `sh`, which Windows doesn't have.

## Run from source

You need [Bun](https://bun.sh). For the desktop window you also need Rust and the [Tauri system libraries](https://v2.tauri.app/start/prerequisites/). On NixOS, `nix develop` provides them.

```sh
bun install
bun run daemon   # terminal 1: the daemon on ws://127.0.0.1:4517
bun run web      # terminal 2: the client on http://localhost:5173
```

Open `http://localhost:5173` in a browser. For the Tauri window, run `bun run desktop` while `bun run web` is running.

Before sending a change, run `bun run typecheck` and `bun run lint`.

## How it's built

- `src/daemon`: a Bun process that runs the agents, stores conversations and serves the client over a WebSocket.
- `src/web`: the React client.
- `src-tauri`: the desktop shell. It starts the daemon beside itself and stops it on exit.

`.github/workflows/build.yml` checks every pull request and every push to `main`, then builds the installers for all five platforms. Pushing a tag such as `v0.1.0` creates a draft release with those installers attached.

## License

[MIT](LICENSE)
