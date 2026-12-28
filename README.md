# Flight Recorder

An AI agent drives a real, sandboxed Chrome to execute a browser test, and the harness records and judges the run:

- screen video;
- event timeline;
- screenshots;
- model transcript.

The harness verifies the outcome itself. It produces a condensed video with idle time compressed, zoom on each action, and chapters marked passed/failed. All network egress goes through an allowlisting proxy.

- **Documentation site:** <https://yorch.github.io/flight-recorder/>
- **Design and acceptance criteria:** [SPEC.md](SPEC.md)
- **Working notes, status and conventions for contributors and agents:** [AGENTS.md](AGENTS.md)

[![A finished run in the console: the verdict, the recording and its chapters](docs/screenshots/run-passed.webp)](docs/screenshots/README.md)

**[See all screenshots](docs/screenshots/README.md)**: the runs board, plan review, a live run, the recording and the evidence.

## Requirements

- Docker Desktop or Docker Engine with Compose v2+ (linux/amd64 or arm64)
- Bun ≥ 1.4 as the package manager, test runner and script runner (`bun.lock` is the only lock)
- `just` for the task recipes (optional — every recipe wraps a command you can run directly)
- Node.js 26 or later on the host (the runtime for the runner, server and scripts; the containers and CI use 26)
- Model API keys as files: `secrets/ANTHROPIC_API_KEY` and/or `secrets/OPENAI_API_KEY`

## Quick Start

```bash
bun install
bun run check                      # lint, typecheck, unit tests + coverage, shellcheck, hadolint

sh scripts/setup-test-secrets.sh   # fixture login credentials; keeps existing files (--force replaces)

# Run the login spec against the bundled fixture site with a real model
COMPOSE_OVERLAYS=tests/acceptance/compose.fixtures.yml \
  scripts/run-test.sh specs/login.json anthropic/claude-opus-5-5
```

## Tasks

`just` wraps the commands you actually type; `just --list` shows all of them.

| Recipe | Does |
|---|---|
| `just install` | `bun install --frozen-lockfile` |
| `just check` | every fast gate from SPEC §14 (lint, typecheck, unit + coverage, UI, shellcheck, hadolint) |
| `just test` / `just cover` | unit tests / unit tests with the coverage gate |
| `just doctor` | toolchain versions, Docker status, which secrets exist (never their values) |
| `just up` / `just down` / `just logs` | console + control-plane on <http://127.0.0.1:7070> |
| `just runner` / `just dev` | runner daemon alone / runner + console in one terminal |
| `just run [spec] [model]` | one run against the fixture site (defaults: login spec, recorded stub) |
| `FIXTURES=1 just dev` | runner + console wired to the bundled fixture internet (`app.test`, …) |
| `just acceptance` | acceptance suite (`ONLY=5,7` or `SKIP=29,32` to narrow) |
| `just last` | newest run's report and artifact path |
| `just screenshots` | retake the [product screenshots](docs/screenshots/README.md) |
| `just site` / `just site-dev` | build / live-edit the documentation site in `site/` |

## Running the platform end to end

```bash
# 1. dependencies + fixture credentials
bun install
sh scripts/setup-test-secrets.sh          # TEST_USER_EMAIL / TEST_USER_PASSWORD for the fixture login

# 2. model key(s) — written as files, never echoed (the console lists a model only if its key exists)
install -m 600 /dev/stdin secrets/ANTHROPIC_API_KEY <<< "$ANTHROPIC_API_KEY"

# 3. check the toolchain, Docker and which secrets are wired
just doctor

# 4. runner + console in one terminal, pointed at the fixture sites
FIXTURES=1 just dev                       # or: FIXTURES=1 just runner  +  just up
```

Without `FIXTURES=1` the `*.test` hosts do not resolve.

#### Linux

- **Network and file owner.** On Linux the runner has to listen on the docker bridge, and the console has to run as your user.
  The `just` recipes take care of both. Without `just`, load the same settings in each terminal first:

  ```bash
  eval "$(sh scripts/host-env.sh)"        # RUNNER_BIND, UI_UID, UI_GID; values you set yourself are kept
  COMPOSE_OVERLAYS=tests/acceptance/compose.fixtures.yml bun run runner
  docker compose -f docker-compose.ui.yml up --build    # in the second terminal
  ```

- **Secrets.** Runs read `secrets/` as uid 1000. If `id -u` prints anything else, let that user read each key you add:

  ```bash
  setfacl -m u:1000:r secrets/ANTHROPIC_API_KEY         # without ACLs: chmod 644, which every local user can read
  ```

- **Firewall.** If the console says the runner is not answering, the host may be dropping traffic from containers. With `ufw`:

  ```bash
  sudo ufw allow from 172.16.0.0/12 to any port 7071 proto tcp
  ```

#### Your first run

Open <http://127.0.0.1:7070> and create a run: goal, start URL (`http://app.test/` for the fixture app),
model, optional plan review, assets. If plan review is on, the run sits in `awaiting_approval` until you
approve or edit the plan in the console; without it the agent starts immediately.

The first run builds the browser, proxy and orchestrator images (a few minutes); later runs reuse them.
While a run is live the console streams progress (phase, steps, tokens, screenshots); when it finishes you get
the verdict plus the condensed video with chapters, the event timeline, the network panel and the report.

The runner keeps its private state (validated request copies, logs) in `./.runner`; `RUNNER_STATE_DIR` moves
it. Every environment variable is listed in SPEC §10.

Each run has a `network` preset: `limited` (default, the spec's allowlist), `offline`, or `full`. `full` still
blocks private, loopback, link-local and cloud-metadata addresses unless the spec lists the host.

### Writing a TestSpec

Runs from the command line take a JSON file instead of the form. Put it under `tests/`, and name it relative to
that folder:

```json
{
  "name": "login",
  "start_url": "https://staging.example.com/login",
  "goal": "Sign in as the test user and open the dashboard.",
  "allowed_hosts": ["static.example-cdn.com"],
  "expect": [{ "kind": "url", "matches": "/dashboard$" }],
  "secrets": {
    "TEST_USER_PASSWORD": { "origins": ["https://staging.example.com"], "input_types": ["password"] }
  }
}
```

```bash
scripts/run-test.sh specs/my-login.json anthropic/claude-opus-5-5   # reads tests/specs/my-login.json
```

- `expect` is what the harness checks at the end. Without it only the criteria of the plan can make a run pass.
- `allowed_origins` are the sites the test may open (default: the start URL's); `allowed_hosts` are servers those
  pages load from.
- Each name under `secrets` is a file `secrets/<NAME>`, and says where its value may be typed. The goal names the
  secret; the value never appears in the spec.

Unknown keys are refused. SPEC §6.1 and §15.1 list every field. `POST /api/runs` takes the form's fields instead
(SPEC §16.2).

### Exposing the console beyond localhost

The console is localhost-only by design and the API has no user auth of its own (SPEC §16.2), so a public
entry point needs an authenticating front. Point the tunnel at the gate, not at the console:

```bash
node scripts/ui-gate.ts      # 127.0.0.1:7072 -> 127.0.0.1:7070, HTTP basic auth
```

The password is generated into `secrets/UI_TOKEN` on first start (mode 0600) and the gate forwards `Host` and
`Origin` unchanged, so the public hostname must be listed in `UI_ALLOWED_HOSTS` when the console starts, as a bare
name when the tunnel is on port 443:

```bash
UI_ALLOWED_HOSTS=qa.example.com just up
```

Put
Cloudflare Access in front of the hostname and the gate will accept a signed Access session instead of prompting
for basic auth (one login, not two): set `GATE_ACCESS_TEAM_DOMAIN` and `GATE_ACCESS_AUD` — see AGENTS.md for the
details. A Cloudflare Tunnel is only one option; any reverse proxy that authenticates works.

Results land in `artifacts/<run_id>/` (the console also offers them as one zip):

| File | Contents |
|---|---|
| `run.json` | verdict and summary |
| `final.mp4` | condensed video |
| `chapters.json` / `chapters.vtt` | chapters |
| `screenshots/` | screenshots |
| `events.jsonl` | event timeline |
| `agent/transcript.jsonl` | model transcript |
| `logs/proxy-access.log` | egress log |

`scripts/run-test.sh` ends with the status and its reason, for example `ERROR: Harness error: secrets/ANTHROPIC_API_KEY is missing: …`.

Exit codes: `0` passed, `1` failed, `2` error (setup, harness or post-processing; no verdict on the site), `3` unverified, `4` cancelled.

## Continuous Integration

Two workflows mirror the gates in SPEC §14.1:

| Workflow | Trigger | Runs |
|---|---|---|
| `ci.yml` | push to `main`, every PR | lint, typecheck (root + ui), unit tests with coverage, UI tests, shellcheck, hadolint, docs-site build, compose config + image builds |
| `pages.yml` | push to `main` touching the docs or site, manual | publishes the documentation site |
| `acceptance.yml` | nightly, manual, or a PR labelled `run-acceptance` (re-runs on later pushes) | the Docker acceptance suite; the manual `live_model` input also runs a real-model smoke |

The `CI` aggregate check is the required status for branch protection. Actions are pinned to commit SHAs and updated by dependabot.

## Acceptance Suite

```bash
bun run test:acceptance            # all SPEC §11 criteria (about 20 minutes)
bun run test:acceptance -- --only 5,17
```

## Roadmap

SPEC §15–16 describe the next features:

- natural-language runs that plan, execute, evaluate and produce a report;
- a host runner daemon;
- a control-plane API with a React web UI for creating, approving and reviewing runs.

These are designed and implemented; see `AGENTS.md` for the current status and `SPEC.md` for the contract.

## Security

The console has no login and is meant for localhost only. See [SECURITY.md](https://github.com/yorch/flight-recorder/blob/main/SECURITY.md) for the trust
boundaries and how to report a vulnerability privately.

## License

[MIT](LICENSE) © 2026 Jorge Barnaby
