# agent

A single-user autonomous agent. One process, one container, one user.
Implements [specs/](specs/index.html); prototype, not hardened.

## Run

```sh
cp .env.example .env      # then put your key in it
chmod 600 .env
task dev
```

Open http://localhost:7770. Add it to the home screen for a full-screen app with its own icon.

Its state lives in `.dev/state.img`, a btrfs image `task dev` makes on first run: conversations'
files are btrfs subvolumes, snapshotted before every turn ([ADR-082](specs/adrs.html#adr-082)), and
the container mounts the image, which is why it runs privileged.

The agent is a Linux program and has one environment: the container it ships in, where a tool is
confined by Landlock exactly as it is in production. `task dev` is the only way to run it, and
`task check` runs the whole suite in `testenv/Dockerfile` — the same Debian, chromium, and kernel CI
uses — so a laptop proves what CI proves rather than a subset of it. On Linux both run directly.
Docker is used where it is installed, Podman otherwise. Off Linux the Go package does not compile
at all, which is deliberate: see [ADR-056](specs/adrs.html#adr-056).
Enable notifications on the settings screen to be told when the agent says something you have
not read, even with the browser closed. On an iPhone, add the app to the home screen first. The
same screen sends a test push and shows what each device's push service answered.

## Tasks

`task` lists every workflow. The commands behind them are plain `go` and `node`, so
nothing here is required.

| | |
| --- | --- |
| `task dev` | Serve the agent in its container, the way production runs it, with tools confined |
| `task check` | Lint, build, and every test suite — run this before committing |
| `task test` | The test suites only |
| `task eval -- schedule` | Put one tool's eval cases to a real model; omit the name for all |
| `task db:clear` | Move the dev state (`.dev/state.img`: sessions, jobs, files) to `.backups/<stamp>` and start fresh |
| `task db:restore` | Put the newest backup back |
| `task db:status` | What the running agent holds |
| `task spec` | Serve the specs at http://localhost:8000 |
| `task tools:reload` | Reload tools from disk without a restart |

`db:clear` refuses while the agent is running. Everything above the `db:` rows runs in the test
container when the host is not Linux, so the first run of the day builds it; after that the image and
the Go caches are reused.

## Configuration

Settings come from the environment. At startup the agent also reads `.env` from the working
directory, one `KEY=VALUE` per line, so the key and any settings live somewhere durable instead of in
a shell you have to remember to prepare. Blank lines and `#` comments are skipped, a leading `export`
is tolerated, and a value may be quoted. A variable already set in the environment wins over the file,
so a one-off override still works:

```sh
AGENT_ADDR=:9090 task dev
```

`.env` holds a credential: keep it mode 600, and out of git. It is already in `.gitignore`, and the
agent warns at startup if other users can read it. It lives at the root of `AGENT_STATE`, so moving that
moves the file with it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | — | Required for model calls. |
| `AGENT_ADDR` | `:7770` | Listen address. |
| `AGENT_STATE` | `.` | What outlives the container: `data/`, `workspace/`, `skills/`, `personas/`, `plugins/`, and `.env` beneath it. The one directory a deployment mounts. |
| `AGENT_HOME` | `.` | What the image ships: `plugins/`, `skills/`, `web/`, `CHANGELOG.md` beneath it. The skills here are read-only; the ones you write live under `AGENT_STATE`. |
| `AGENT_READ_PATHS` | none | Extra directories a tool may **read**, `:`-separated. A tool otherwise reads only the runtime, the tool directory, and its own session's working directory, and writes only the latter. It only adds; nothing here removes a boundary. |
| `AGENT_TOOL_PORTS` | none | Extra TCP ports a tool may **connect** to, beyond the web's 80 and 443: 22 for git over ssh, say, or a development server's port. A port opens to every address at once, so name one knowing what else answers on it on the container's networks, a hosting platform's databases and administrative pages among them. The operator's own port is never added: a tool that could reach it could create a conversation holding a credential. The Plugins screen shows what is in force. |

That is the whole list. There were eighteen: seven paths that only ever said
where two roots were, four numbers nothing ever set — two of them defaults for a
per-session setting the interface already edits — and the eval model, which
configures `cmd/eval` and not the agent, so it is now a flag on that command.
The model a conversation starts on was one too; it is now the one last chosen in
the interface, kept in `AGENT_STATE/data/preferences.json`.

Every one of these is in [`.env.example`](.env.example) with its default, and a
test checks that in both directions: a setting missing from that file is one
nobody can find, and one listed there that nothing reads is worse, because
changing it appears to do something.

## Layout

```
Taskfile.yml       every workflow; `task` lists them
cmd/agent          entry point
cmd/eval           puts each tool's eval cases to a real model
cmd/plugins        fetches the bundles plugins.lock names, checking each sha256
plugins.lock       the bundles and skills the image ships: version, address and sha256 of each
internal/app
  loop.go          assemble, call, dispatch tools, repeat
  projection.go    transcript → messages (pure; tested)
  sessions.go      prompt entry, availability, summary, rotation, fork
  sched.go         ticks, checks, run log, circuit breaker
  tools.go         the registry: built-in tools and the ones bundles offer
  bundles.go       an MCP bundle: read, started confined for each call
  plugins.go       install, configure and remove bundles
  builtins.go      the tools that are the agent's handle on itself
  store.go         JSONL transcripts, SQLite for everything else
  files.go         one working directory per session; uploads, listing, copy on fork
  sandbox.go       what a tool may read and write, enforced by the OS
  portable.go      session export and import, as a zip
  http.go ws.go    the only network surface
web/               the PWA
skills/            prose the agent loads on demand — the ones that ship, read-only.
                   voice-over, a page on starting its plugin, is kept here; the others are fetched;
                   the ones you write through the interface live under AGENT_STATE
plugins/           the bundles plugins.lock names, fetched by `task plugins:fetch`
                   (not checked in): bash read write edit clock web_fetch web_browse
                   web_search. They are developed in github.com/JonasPf/agent-plugins
data/sessions/<id>/{meta.json,transcript.jsonl}
data/db/agent.db   the database and its journals, alone in a directory of their
                   own because Landlock grants a tree or it does not
workspace/<id>/    one working directory per session, a btrfs subvolume
snapshots/<id>/    what each working directory was before each turn, read-only
```

Deleting `data/db/agent.db` and restarting rebuilds session metadata and the search index from the
transcripts.

## Deploy

One image, one container, two mounts. Nothing in this repository names a hosting
platform: the image is a plain OCI image, and anything that runs one runs it.

```
push to a branch → PR → .github/workflows/check.yml runs `task check`
merge to main    → .github/workflows/release.yml builds the image, pushes it to
                   GHCR, and POSTs to $DEPLOY_WEBHOOK if that secret is set
```

The image is built by CI and pulled by tag; the server never compiles anything.
`Dockerfile` is three stages — build the agent, every tool, and a pinned `gh`;
fetch a static `nix`; then a Debian runtime with `git`, `gh`, `chromium`, `curl`,
`wget`, `python3`, `perl`, and `nix`. Anything else a conversation needs, the agent
installs with Nix (ADR-072). The sandbox needs no package: Landlock is the kernel's.

The runtime is Debian because tools are subprocesses: the shell bundle execs
`/bin/sh`, and the model writes GNU-flavoured shell. `agent -health` is the
container's health check, so it depends on nothing but the agent.

### The volumes

Everything that outlives the container is under `/app/state`. Mount one filesystem
there and a redeploy keeps every conversation, job, and file.

That filesystem must be **btrfs**, mounted with `noatime,user_subvol_rm_allowed`, and owned by the
image's user (uid 10001): each conversation's files are snapshotted before every turn, so a revert
puts them back and a fork shares them instead of copying ([ADR-082](specs/adrs.html#adr-082)). The
agent refuses to start on anything else, and says why. A Docker named volume is a directory on the
host's own disk, so it is not one: mount btrfs on the host and bind-mount that path at `/app/state`.
A btrfs image file on an ext4 host works:

```
truncate -s 20G /var/lib/agent-state.img && mkfs.btrfs /var/lib/agent-state.img
echo '/var/lib/agent-state.img /mnt/agent-state btrfs loop,noatime,user_subvol_rm_allowed,nofail,x-systemd.before=docker.service 0 0' >> /etc/fstab
mkdir -p /mnt/agent-state && mount /mnt/agent-state
mkdir /mnt/agent-state/data && chattr +C /mnt/agent-state/data   # before anything is in it
cp -a <the old volume's directory>/. /mnt/agent-state/            # agent stopped
chown 10001:10001 /mnt/agent-state
```

The image file takes disk only as it fills, so size it below the host's free space: a btrfs that
believes it has room the host does not have fails its writes. It grows later without unmounting:
`truncate -s` the file larger, `losetup -c` its loop device, `btrfs filesystem resize max` the
mount. `nofail` keeps a mount that fails at boot from stopping the machine; the agent then finds the
plain directory beneath, refuses to start, and says why. `x-systemd.before` mounts it before Docker
starts the container.

`chattr +C` marks `data/` not to copy on write. The database is rewritten in place, which
copy-on-write fragments, and nothing there is snapshotted. The mark reaches only files made after
it, so it goes on before anything is copied in.

The working directories copied across are plain directories; the agent makes each a subvolume
when it starts. `noatime` matters: without it, reading a file counts as a change, and a turn that
only read takes a snapshot it did not need.

```
/app/state/data       transcripts, the database and its journals, the search index
/app/state/workspace  one working directory per session
/app/state/skills     the skills you write, which the image would otherwise replace
/app/state/personas   the personas you write; the built-in one needs no file
/app/state/plugins    the tool bundles you install, one folder each (ADR-085)
```

They are two directories for the agent's convenience, not a boundary. The
boundary is Landlock: a tool is granted its own session's directory and the
directory the database lives in, and is denied everything else — the other
directory included, whether or not it shares a mount. Both are derived from
`AGENT_STATE`, so the layout is one decision rather than two that have to
agree.

The programs conversations install need a second volume, at `/nix`. That is the
Nix store, and it cannot move under `/app/state`: every program in Nix's
download cache has `/nix/store` built into it, so a store anywhere else would
have to compile everything, and the agent compiles nothing. Without the volume,
each redeploy empties the store, and the agent fetches every conversation's
packages again when it starts; until a conversation's are back, its programs
are missing.

### Running it

```sh
docker run -d --name agent \
  -v /mnt/agent-state:/app/state \
  -v agent-nix:/nix \
  -e OPENROUTER_API_KEY=sk-... \
  -p 127.0.0.1:7770:7770 \
  ghcr.io/<owner>/agent:latest
```

| Variable | Is |
| --- | --- |
| `OPENROUTER_API_KEY` | Required for model calls. |

`web_search` needs a Tavily key. Set it on the Plugins screen, on the `web-search` bundle; a free account gives 1,000 searches a month and takes no card. It is not read from the environment.

A credential for one piece of work — `GH_TOKEN` for a repository, `GITLAB_TOKEN`,
a clone URL in `AGENT_REPO` — is not set in the deployment at all. It is a
**variable of the conversation** doing the work: set when the conversation is
started or forked, or later under **Details → variables**, and given to that
conversation's tools and checks and no other's. Its value is never shown again
once entered, and an export carries only its name. The agent's own environment,
`OPENROUTER_API_KEY` included, reaches no tool on a conversation's behalf.

| Variable | For |
| --- | --- |
| `GH_TOKEN` | Fine-grained, one repository, contents + pull requests write, no workflow scope — what the agent needs to propose changes to itself. The most it can do with this is open a pull request nobody has merged yet. |
| `AGENT_REPO` | The repository the agent clones when it changes itself. |
| `GITLAB_TOKEN` | A personal or project access token, `api` + `write_repository`, for the GitLab projects the agent works on. Read by `glab`, and by `git` when it is in the clone URL. |

Every other setting has a default; the table under [Configuration](#configuration)
has the rest.

**The agent has no login of its own** — one person, no accounts. It publishes no
host port in production and expects a reverse proxy in front of it terminating
TLS and demanding a credential. Binding to `127.0.0.1` above is the same idea on
a single box. Putting the container on a public port with nothing in front of it
exposes an interface that runs shell commands.

### Deploying to Dokploy

An example, not a dependency — the deployment described here is the one that
runs, and nothing in the repository is shaped around it.

1. Create an **Application**, provider **Docker**, image
   `ghcr.io/<owner>/agent:latest`.
2. **Environment**: `OPENROUTER_API_KEY`. A credential for one piece of work,
   such as `GH_TOKEN`, is set on the conversation doing it instead.
3. **Advanced → Volumes**: a bind mount, host path `/mnt/agent-state` → `/app/state`
   (the btrfs filesystem above, which a volume mount cannot be), and a volume
   mount `agent-nix` → `/nix`.
4. **Advanced → Resources**: a memory limit. A single-user agent on a shared host
   without one takes the machine down with it; 512 MB is enough. An install
   adds up to about 160 MB while it runs, one at a time.
5. **Advanced → Security**: switch on Basic Auth and set a user and password.
   This is the whole of the access control.
6. **Domains**: the hostname, port 7770, HTTPS on, Let's Encrypt.

Then set `DEPLOY_WEBHOOK` in the repository's GitHub Actions secrets to the
application's deploy webhook URL, so a merge to `main` publishes the image and
the host pulls it.

Secrets live where it is deployed (`OPENROUTER_API_KEY`), in the conversations that use them, and in
GitHub Actions (`DEPLOY_WEBHOOK`); none of them are in this repository.

## Changing the agent

The agent can propose changes to itself: asked to, it clones this repository into a session's
working directory, edits it there, and opens a pull request that goes through the pipeline above. It
cannot change the copy of itself that is running, and it cannot merge.

There is no code for this. The whole of it is:

| What | Is |
| --- | --- |
| `git` and `gh` in the image | The two programs it needs. The shell, the file tools and the network are there for every other task |
| `GH_TOKEN`, `AGENT_REPO` | A credential and an address, set as variables of the conversation doing the work |

No tool, no API route, no branch in the loop — nothing in any package knows this capability exists,
and a test fails if that changes. Deleting the two packages deletes the capability. There is no
skill for it: the one there was, `changing-yourself`, was never read and was removed (ADR-064), so the
procedure is what you ask for in the conversation and what this repository's `AGENTS.md` says.

**Nothing in the agent enforces a procedure.** A message or a skill is advice to a model that
already has a shell. The controls are all outside: the credential's scope, branch protection, a pull-request
pipeline with no secrets, and the sandbox that keeps a tool out of the running agent's directories.
Where the sandbox does not run, the pipeline is not the only way in.
See [ADR-036](specs/adrs.html#adr-036) and [Changing the agent](specs/architecture.html).

## What is not built

- Tailscale Serve: the deployment uses a password in front of a public hostname instead — [ADR-038](specs/adrs.html#adr-038).
- The tool sandbox runs where the host permits unprivileged user namespaces. Where it does not, the interface says `NOT ENFORCED` rather than implying a boundary that is not there.
- Token counts are estimated at four characters per token, not tokenised.
