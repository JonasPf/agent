# Agent — Agent Guide

A single-user autonomous agent in Go: one process, one container, one user. It holds long-lived
conversations and schedules work inside them. Nothing crosses from one conversation to another on its
own: what one holds, another reaches by searching for it (ADR-055). It cannot modify the copy
of itself that is running: a tool reads and writes only its own session's working directory, and the
plugin and skill directories are outside it. What it can do is propose a change — a branch, a pull
request, a pipeline — which a person reviews and merges.

The guiding constraint is **no surprises**, in two halves. Nothing happens that the user cannot see:
every scheduled action and check leaves a visible row or transcript line. And nothing about
the agent changes that the user did not approve: the agent they talk to tomorrow is the one they
merged today. Prototype, not hardened.
See [`specs/index.html`](specs/index.html).

## Build, run, lint, test

Workflows live in [`Taskfile.yml`](Taskfile.yml); run `task` to list them.
`OPENROUTER_API_KEY` must be set to run the agent or the evals (not needed to
build, lint, or test); the agent reads it from `.env`, and `task` loads that
file too.

**There is one environment: Linux, in the container** ([ADR-056](specs/adrs.html#adr-056)).
Every task that compiles, tests, or runs the agent goes through `on:linux`,
which does the work directly where the host is already Linux — CI, a Linux
desktop, the test container itself — and otherwise builds `testenv/` and runs it
in there. Off Linux the Go package does not compile: `internal/app` binds
Landlock and prctl directly and has no fallback, so `go test ./...` on a Mac is
not a faster version of the check, it is a compile error. Use the tasks.

| Task | Command | Notes |
|------|---------|-------|
| **Build** | `task build` | Compiles all packages. Agent entry point is `./cmd/agent`. |
| **Run** | `task dev` | Builds the runtime image and serves http://localhost:7770, tools confined. The only way to run the agent. Its state is one btrfs image, `.dev/state.img`, made on first run and mounted by a privileged container (ADR-082). See the README table for `AGENT_*` env vars. |
| **Lint** | `task lint` | `gofmt -l .` must print nothing, then `go vet ./...`. `task fmt` fixes formatting. |
| **Test** | `task test` | Go tests across the agent, under the race detector, against the bundles `plugins.lock` names, which it fetches first; the browser's pure helpers (`web/*.test.js`) under node's built-in runner. The browser helpers are pure node and also run straight off the host: `node --test web/*.test.js`. |
| **Check** | `task check` | Lint, build, and test together. The pre-commit gate; see below. |
| **Eval** | `task eval -- [tool...]` | Puts each tool's eval cases to a real model. Costs money; results vary. `go run ./cmd/eval -model <id>` puts the cases to another model; the default is `DefaultEvalModel` in `internal/app/evals.go`, and a run against a model the gateway no longer lists says so rather than failing every case. Not part of the test run. |
| **Reset** | `task db:clear` | Moves the dev state image (sessions, jobs, files, snapshots) to `.backups/<stamp>`; `task db:restore` puts the newest back. Refuses while the agent is running. |
| **Inspect** | `task db:status` | What the running agent currently holds. |
| **Specs** | `task spec` | Serves `specs/` at http://localhost:8000, where the API page loads `openapi.yaml`. Not part of `check`. |
| **Reload tools** | `task tools:reload` | Asks the running agent to reload tools from disk. |

### Before committing

After every change, and **before committing**, these must all run successfully:

```sh
task check
```

That runs lint, build, and every test suite — in `testenv/Dockerfile` (Debian,
chromium, Landlock, `AGENT_TEST_FULL=1`) unless the host is already Linux. The
temporary directory is a btrfs image mounted over `/tmp` (`testenv/btrfs.sh`),
because the agent keeps conversations' files only on btrfs (ADR-082); the test
container and CI's job container run privileged to mount it. On a Linux host
outside a container, point `TMPDIR` at a btrfs filesystem mounted
`noatime,user_subvol_rm_allowed`, or `internal/app`'s tests fail at the start
saying so. The test container is
the environment CI uses, so a green run here is a green run there, and a test
that cannot run fails rather than saying NOT RUN. The first run of the day
builds the image; after that the image and the Go caches are reused.

`task eval -- <tool>` goes to the same place, which is how the browser tools'
evals get a browser.

Do not commit if any of them fail. Fix the change (or the tests) until all
of them pass.

**Never skip, disable, or exit tests early to make a run pass.** Do not add
skips, `t.Skip`, `xfail`, `.only`/`.skip`, early returns, commented-out
assertions, or loosened checks to get green. A test must be free to fail when
there is a legitimate reason — a failing test is signal, not an obstacle.
Investigate and fix the underlying cause (in the code or, if the test itself is
genuinely wrong, in the test with a clear reason) rather than suppressing it.

## Every criterion is tested end to end

[R5](specs/index.html) requires each acceptance criterion in the spec to be
covered by a test that drives the system through a real surface — the HTTP API,
the WebSocket, a browser, or a tool run as an actual subprocess. Only the model
provider and the public web may be substituted; everything inside the container
is exercised as shipped.

When you add or change a criterion, add or update the end-to-end test that names
it. A unit test is welcome alongside, but does not discharge the criterion.

## Tools live in bundles, outside this repository

A tool is either built into the agent or offered by an MCP server in a bundle
([ADR-085](specs/adrs.html#adr-085), [ADR-088](specs/adrs.html#adr-088)), or
by a remote MCP server the operator adds by its address on the Plugins screen
([ADR-095](specs/adrs.html#adr-095)); neither kind of plugin lives in this
repository.

**Built in** are only the agent's handles on itself: `schedule`,
`session_search`, `skill_read`, `call_model`, `packages`,
`resource_read`, `reload_tools`. Each has `manifest.json` and `eval.json` under
`internal/app/builtin/<name>/` and its code in `internal/app`. Add one only for
something a bundle cannot be handed.

**Everything else is a bundle**, developed and released in
[agent-plugins](https://github.com/JonasPf/agent-plugins): `bash`, `read`,
`write`, `edit`, `clock`, `web_fetch`, `web_search`, `web_browse`. Do not add a
tool's code here. To change one, change it there, release it, and update its
entry in [`plugins.lock`](plugins.lock) (version, address, and sha256 for each
architecture, from the release's `sha256sums.txt`).

`task plugins:fetch` unpacks the locked bundles into `plugins/` (not checked
in); the test, eval, and image builds all run it, so tests run the tools the
image ships. A test that needs a tool of its own makes one from the stand-in
server in `testenv/mcp/shell` (`writeTool` and `writeBundle` in the tests).

**Skills ship the same way.** `researching`, `keeping-records`,
`writing-skills` and `video-edit` live in agent-plugins and are named in
`plugins.lock` with `"kind": "skill"`; the fetch unpacks them into `skills/`
beside `voice-over`, the one skill still kept here: a short page saying how
to start the voice-over bundle in this agent (ADR-091). Do not edit a fetched
skill in this repository: change it there, release it, update the lock.

**The agent is never rebuilt or restarted for a tool.** Install the bundle on
the Plugins screen, or call `reload_tools` (or `task tools:reload`).

## Watch: skills inside bundles

The operator wants skills to stop being installed on their own (the Skills
screen, `/skills/install`, `"kind": "skill"` in `plugins.lock`) and to arrive
inside MCPB bundles, served by the bundle's server as the skills extension
(SEP-2640, `io.modelcontextprotocol/skills`) describes. That waits until the
standard and the Go SDK carry it. Keep an eye on it for them:

- **When:** at the start of a session, if the date under "Last seen" is more
  than seven days old.
- **What:** with `gh api` and the SEP's page,
  - the Go SDK: whether PR #1238 (SEP-2640 support) and #1240 (a filesystem
    provider) in `modelcontextprotocol/go-sdk` are merged, and whether a
    release carries them;
  - releases of `modelcontextprotocol/ext-skills`;
  - <https://modelcontextprotocol.io/seps/2640-skills-extension>: its status,
    and the methods a host must speak;
  - `modelcontextprotocol/mcpb`: any manifest field or proposal for skills.
- **Then:** if anything differs from "Last seen", say so in the first lines of
  your reply: what changed, and whether it is now enough to start. Update "Last
  seen" in your next pull request. If nothing changed, change only its date,
  in a commit you are making anyway, never in one of its own.
- **Enough to start** is a Go SDK release the agent can move to that lets a
  client call `skills/list` and read `skill://` resources.

**Last seen, 2026-11-26:** SEP-2640 is Final: `skills/list` and `skills/get`,
with `resources/directory/read` optional. ext-skills is at v0.1.0
(2026-11-20). The Go SDK's newest release is v1.9.0-pre.1 (2026-11-17), with
no skills support; #1238 is open with changes requested, and #1240 is open.
The agent is on v1.7.0. MCPB has nothing on skills and has not changed since
2026-05-26.

## Every tool ships eval cases

A tool's `description` and `parameters` are the surface the model programmes
against, and no deterministic test can tell whether they read correctly. So
every built-in carries an `eval.json` beside its manifest, and every bundle
carries `evals/<tool>.json` for each of its tools — requests put to a real
model, and what its tool use must look like. `go test ./...` fails if a shipped
tool has none. A tool only a page may call (`_meta.ui.visibility: ["app"]`,
ADR-090) has none: a model is never shown it.

When you add a built-in, write its eval cases in the same change, and run
`task eval -- <tool>`. A failing case is usually a defect in the description,
not in the model; fix it there. See [`specs/tools.html`](specs/tools.html).

## Develop with TDD

Use test-driven development. Before changing behavior, write a test that
captures the intended behavior and watch it fail (red), then make the change to
turn it green, then refactor while keeping it green. A new or changed acceptance
criterion gets its end-to-end test (R5, above) written first.

## Say what changed, in the changelog

[`CHANGELOG.md`](CHANGELOG.md) ships inside the image and is what the version
screen reads — the container has no repository to derive one from. **A change to
behaviour belongs there in the same commit that makes it**, the same rule the
specs follow.

One `##` section per day of merged changes, newest first, each entry a sentence
or two saying what is different now. Write for whoever opens that screen on a
phone after an upgrade, not for whoever reviews the diff.

Nothing above the first dated section reaches the screen: the version endpoint
serves the file from its first `##` on, which is why this instruction lives here
and not in the file it is about.

## Keep specs and code in sync

The specification in [`specs/`](specs/index.html) and the code are two views of
the same system and must not diverge. **Every change to behavior must be
reflected in the specs in the same change** — update the relevant spec
document(s) alongside the code. The specs are HTML: `architecture.html`,
`sessions.html`, `jobs.html`, `tools.html` (with one `tool-<name>.html` per
tool), `skills.html`, `webui.html` (with `mock.html`), `api.html` (rendering
`openapi.yaml`, the one API document: a route added or removed without it
fails a test), and `adrs.html` for decision records. `task spec` serves them at
http://localhost:8000.

**The spec has priority unless explicitly stated otherwise.** When the code and
the spec disagree, treat the spec as the source of truth and bring the code into
line with it — unless the task explicitly says the spec is wrong and should be
changed to match new intent. In that case, change the spec first, then make the
code conform.
