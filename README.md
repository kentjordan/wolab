# wolab

**An agentic-first working environment for data, made for Mac.**

wolab puts notebooks, data files and Claude Code in one app. Claude Code works right inside it:
it edits your notebooks, and every change shows up as a diff you accept or revert.
Local-first, made for data professionals.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/claude-edits-notebook-dark.png">
  <img src="docs/images/claude-edits-notebook-light.png" alt="Claude Code edits a marimo notebook in wolab; the changed cell shows a diff with Accept and Revert">
</picture>

## Features

- **Claude Code, built in.** It reads, edits and runs your notebooks, and you review each change
  in the cell. No extra AI subscription: it runs on the Claude plan you already have.
- **Interactive charts** in marimo and Jupyter notebooks, with Plotly, Altair, Bokeh and
  matplotlib. Pop any chart out into its own window; it follows its cell when that re-runs.
- **Excel workbooks** open with their formats and formulas, no Excel needed. CSV, Parquet,
  Arrow and JSON Lines files open as a table you can sort and filter.
- **Databases.** Open SQLite and DuckDB files, browse their tables and run SQL right next to
  your code.
- **A new project in one click:** marimo, Jupyter or plain Python, each with its own
  environment and instructions for AI agents.
- **Python is built in.** wolab installs Python, Jupyter and Claude Code for you, and every
  project gets its own `.venv`. Nothing to set up first.
- A code editor (Monaco) and a terminal, all working on the real project files.

<table>
  <tr>
    <td><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/chart-window-dark.png">
  <img src="docs/images/chart-window-light.png" alt="A chart popped out into its own window">
</picture></td>
    <td><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/spreadsheet-dark.png">
  <img src="docs/images/spreadsheet-light.png" alt="An Excel workbook with its formats and formulas">
</picture></td>
  </tr>
  <tr>
    <td align="center">Charts in their own window</td>
    <td align="center">Excel workbooks, no Excel needed</td>
  </tr>
  <tr>
    <td><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/database-viewer-dark.png">
  <img src="docs/images/database-viewer-light.png" alt="A SQLite database with a SQL query and its results">
</picture></td>
    <td><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/new-project-dark.png">
  <img src="docs/images/new-project-light.png" alt="The dialog for a new marimo project">
</picture></td>
  </tr>
  <tr>
    <td align="center">SQLite and DuckDB, with SQL</td>
    <td align="center">A new project in one click</td>
  </tr>
</table>

## Install

Download the disk image from [Releases](https://github.com/kentjordan/wolab/releases) and
drag wolab to Applications.

- A Mac with Apple silicon and macOS 13.3 or later. Nothing else has to be installed:
  [uv](https://docs.astral.sh/uv/) is in the app, and a setup window comes before the first
  start. It downloads Claude Code, Jupyter, the packages for data previews and the Python
  version you pick, about 300 MB. Later it is in the menu, under *wolab → Setup…*
- New projects get a `.venv` with marimo or `ipykernel` and a Python version of your choice.
  For other projects, wolab offers to create one, or uses the marimo on `PATH` or `uvx marimo`.
- A Claude account for Claude Code. Sign in from the Claude panel; a sign-in
  made with `claude` in a terminal counts too, and signing out signs out both.
  wolab only runs Claude Code's own `claude auth` commands and never sees the
  credentials. The agent runs on the **Claude Code Python SDK** (`claude-agent-sdk`).

## Development

You need Node.js, the Rust toolchain and uv. The development build uses the uv on `PATH`.

```sh
npm install
npm run tauri dev            # run the app
npm run build                # type-check + frontend build
cd src-tauri && cargo clippy && cargo test
```

`npm run tauri build -- --bundles app` makes `src-tauri/target/release/bundle/macos/wolab.app`.

The development build and the bundled app keep separate settings and chat lists,
because macOS stores a web view's data per app.

- **Python helpers.** `src-tauri/resources/*.py` are compiled into the app. Each has a
  lock file, so starting one never looks for new releases. `npm run lock:sidecars`
  updates them (and with them the Claude Code version) and checks that nothing has to be
  compiled on the user's Mac; rebuild afterwards.
- **uv.** `scripts/uv.sh` downloads the version that goes into the app when it is bundled.
- **Icon.** The source is `public/wolab.svg`. Export it as a 1024 px PNG and run
  `npx tauri icon <file>.png`.
- **Logos.** Those of Jupyter (in `components/logos.tsx`) and marimo (`public/marimo.png`) are
  from these projects and belong to them.

## Release (macOS)

This needs some preparation, but only once:

- a *Developer ID Application* certificate in the keychain. Xcode creates one under
  Settings → Apple Accounts → Manage Certificates.
- the login for Apple's notary service, also in the keychain:
  `xcrun notarytool store-credentials wolab`. Leave the API key empty and use an
  [app-specific password](https://support.apple.com/102654).

Then, for each release:

1. Set the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`.
2. `npm run dmg` makes the disk image, signed and notarized:
   `src-tauri/target/release/bundle/wolab_<version>_apple-silicon.dmg`

   Apple's check takes minutes, sometimes hours. It goes on if the wait is interrupted. Once
   `xcrun notarytool history --keychain-profile wolab` says *Accepted*, finish with
   `xcrun stapler staple <disk image>`.
3. `gh release create v<version> <disk image>`

An app from `npm run tauri build` alone is not notarized. macOS blocks a downloaded copy of
it until it is allowed under System Settings → Privacy & Security.

## Architecture

```
src/                          React frontend
  setup.tsx                   the setup window, a page of its own (setup.html)
  state/                      stores: project, editor tabs, conversations, sign-in, notebooks, terminal, ui
  lib/                        IPC types, notebook format, matching and merging of cells, diffs
  components/
    Start.tsx                 start screen: templates, recent projects, sign-in
    StartWindow.tsx           its frame, which the setup window has as well
    NewProject.tsx            the dialog for a new project
    explorer/                 project tree (create/rename/move/delete, dirty + agent badges)
    editor/                   Monaco code editor, tabs, conflict bar, diff view
    notebook/                 notebook view for marimo (.py) and Jupyter (.ipynb)
    servers/                  Servers panel: Jupyter and marimo, connecting to another Jupyter server
    viz/                      sandboxed chart renderer, in-app visualization windows
    preview/                  file preview registry + viewers (data, documents, images, media, code)
    claude/                   Claude panel (chat, approvals, questions, plans, sign-in), dashboard
    terminal/                 xterm.js terminals
src-tauri/src/                Rust backend
  fs_ops.rs, watcher.rs       project-scoped file commands; recursive watcher -> `fs-changed`
  pty.rs                      PTY shells (portable-pty) streamed over Tauri channels
  marimo.rs, http.rs          one marimo server per project + proxy to its host API
  jupyter.rs, data.rs         sidecars for Jupyter and for data files (JSON lines)
  claude.rs                   Claude sessions and `claude auth` (process + JSON lines)
  attachments.rs              pictures and dropped files for Claude
  save_as.rs                  asks where to save the picture of a chart
  agents.rs                   finds the AI agent that changed a file
  python.rs, setup.rs         finding interpreters, creating environments, installing packages
  sidecar.rs, setup_window.rs the Python helpers; the window that installs what they need
  window.rs, recent.rs        sizes of the window for the start screen and a project; what the
                              start screen says about a project
  templates.rs                new projects
src-tauri/templates/          their files for AI agents (AGENTS.md, CLAUDE.md, .claude/)
src-tauri/resources/
  claude_bridge.py            ClaudeSDKClient bridge (claude-agent-sdk) + in-process `ade` IDE tools
  jupyter_host.py             runs or connects to a Jupyter server and drives its kernels
  data_service.py             DuckDB/pyarrow/openpyxl previews and profiling
public/viz/sandbox.html       chart renderer loaded in an opaque-origin sandbox
public/viz/downloads.js       takes the pictures that charts save, for every sandboxed output
```

### How the pieces stay in sync

- **Editor <-> disk.** Every open file is a Monaco model. Changes made on disk by Claude,
  the terminal, git or a notebook server reload in place (undo kept, changed lines
  highlighted) unless you have unsaved edits; then a conflict bar offers compare / keep
  mine / load disk version. The backend refuses a save if the file changed since it was loaded.
- **marimo notebooks.** The view is built here; marimo runs the kernel. Rust talks to
  marimo's host API (`/api/marimo/v1`) and relays its events. marimo runs with `--watch`
  and autorun, so cells that change on disk run by themselves. marimo numbers its cells
  anew whenever it reads the file, so `lib/cellIds.ts` keeps the ids of the view stable
  and translates them.
- **Jupyter notebooks.** `jupyter_host.py` starts a Jupyter server for the project, or uses
  one you connect to; other clients of that server share the kernels. The `.ipynb` file is
  read and written by the frontend (`state/jupyter.ts`).
- **Live edits.** A change made outside (by Claude, a script, git) is merged into the open
  notebook: `lib/cellMatch.ts` finds out which cell is which, `lib/notebookMerge.ts` combines
  it with your unsaved edits. Cells, editors, charts and the scroll position stay as they
  are. A changed cell shows the diff in its own editor (`notebook/inlineDiff.ts`), with
  Revert and Accept floating at the lower edge of its code; the bar below the notebook leads
  from change to change. A file that is broken or half written is reported above the notebook
  and not taken over.
- **Who made a change.** Changes are marked as Claude Code's when it works in the panel, but
  also when it runs elsewhere, e.g. in a terminal: `agents.rs` looks for the file in Claude
  Code's session records. All others count as made "outside wolab".
- **Visualizations.** Plotly, Vega-Lite (Altair), Bokeh and other HTML outputs render in an
  `allow-scripts` sandbox with an opaque origin (bundled libraries, offline); images render
  natively. Any chart can open in an in-app window that stays bound to its cell and refreshes
  when it re-runs. Windows can be saved as `.ade/visualizations/*.viz.json`. A sandbox can't
  save files, so the picture from a chart's own button (Plotly's camera, for example) goes to
  wolab, which asks where to save it.
- **File previews.** `components/preview/PreviewRegistry.ts` maps extensions to lazily
  loaded viewers. Binary files are served through the asset protocol, scoped to the open
  project. Data files go through the DuckDB sidecar, which pages, sorts, filters and profiles
  server-side (database files are opened read-only).
- **Claude Code.** Each conversation has its own `ClaudeSDKClient` in the project folder and
  goes on when you open another one. The dashboard lists what they wait for, do and did last,
  in all projects. Permission prompts come through `can_use_tool` and are answered in the
  panel, in a review tab or on the dashboard. New conversations start in Manual mode with
  extra high effort. Each message carries an `<ide_context>` block (active file, selection,
  notebook state). Claude also gets in-process IDE tools on the `ade` MCP server:
  `notebook_state`, `run_cells`, `arrange_cells`, `open_visualization` and `open_file` (the
  name `ide` is reserved by Claude Code). Your own MCP servers can be enabled in the `/` menu.
- **Messages.** What you send while Claude works waits in Claude Code's own queue; until it is
  taken up, you can edit it, remove it or send it at once. Files, folders and pictures can be
  dropped or pasted into the prompt, lines and cells added with ⌘L (`lib/attachments.ts`).
  Pictures are sent as pictures, everything else as text that Claude Code expands.
- **Setup.** At the start, `uv sync --offline` finds out within milliseconds whether everything
  is there, and installs what is already in uv's cache. When something has to be downloaded,
  the setup window opens first and wolab's own window after it, so an update with newer
  helpers brings it back. Nothing else downloads parts of wolab. The helpers always run on the
  same Python, whichever version is picked for the projects.
- **New projects.** Every template comes with instructions for AI agents: `AGENTS.md` for all
  of them, and for Claude Code a `CLAUDE.md` that imports it, with skills, rules and a review
  agent in `.claude/`. `templates.rs` fills in the commands for uv or pip. The Python version
  is in `.python-version`, where uv looks for it.
- **Processes.** Children run in their own process groups and are stopped on exit (including
  SIGTERM/SIGINT) and when the UI reloads. marimo servers are recorded in a registry, so a
  later launch ends any left behind by a killed instance. Variables identifying a parent
  Claude Code session are removed from every spawned process.

### Test automation (debug builds only)

Set `AN_AUTOMATION_PORT` when launching a debug build to accept JS over
`http://127.0.0.1:<port>` that runs in the webview (used for end-to-end checks).
Build the frontend with `VITE_AN_TEST_HOOKS=1` to get the app's stores as `window.__an`
in a bundled debug build. Release builds never start this listener.
