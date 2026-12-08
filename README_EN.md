<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/logo-en-dark.svg">
    <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/logo-en.svg" alt="dsh-leader-agent: a Leader keystone fanning out into parallel worker tracks" width="460">
  </picture>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.md">简体中文</a> | <a href="https://fengshenx.github.io/dsh-leader-agent/">Website</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-leader-agent"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
  <a href="https://github.com/fengshenx/dsh-leader-agent/actions/workflows/ci.yml"><img src="https://github.com/fengshenx/dsh-leader-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square"></a>
  <img alt="dsh version" src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.2-4b6fff?style=flat-square">
  <img alt="status" src="https://img.shields.io/badge/status-developer%20preview-7da1de?style=flat-square">
  <a href="https://www.npmjs.com/package/dsh-leader-agent"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
  <a href="https://github.com/fengshenx/dsh-leader-agent/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/fengshenx/dsh-leader-agent?style=flat-square&color=4b6fff"></a>
</p>

# dsh-leader-agent

**One Leader drives ten features in parallel: split the work, dispatch it, watch every task to done, collect the results, run the review.**
A leader / worker orchestration plugin for DeepSeek Harness (dsh): project tree, delivery board, and persistent worker sessions.

<p align="center">
  <a href="#install"><b>Install</b></a> &nbsp;·&nbsp;
  <a href="#quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="#what-it-does">What it does</a> &nbsp;·&nbsp;
  <a href="#how-it-runs">How it runs</a> &nbsp;·&nbsp;
  <a href="#faq">FAQ</a> &nbsp;·&nbsp;
  <a href="#docs">Docs</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/3f4723570d21d1c058826a815b940aa759830fbe/docs/assets/readme/board-en.png" alt="A delivery board with ten active cards: 1 to 10 each carry dev and review executors with running signals" width="1200">
  <br>
  <sub>Captured from a real host with a local mock: one Leader, one board, ten tasks in flight</sub>
</p>

## What it does

| | | |
|---|---|---|
| **Ten features in parallel** one worktree each, no overwrites; the Leader splits and dispatches instead of you babysitting | **See who is working** one board per project; cards show executors and signals; all subtasks done before acceptance | **Take over any time** click a slot to jump into that worker's session and see where it is stuck |
| **Pick a model per task** strong models for heavy work, fast ones for checks; ask `list_worker_models` for routes | **Many projects at once** one Leader per project; deleting a project keeps its folder and sessions | **Stalls surface** no report for 15 minutes triggers a patrol reminder with the card and last report |

The board has two views: the **work list** (above, default) is one card per task with slot chips naming the executors; the **cinematic map** draws the same board as a trunk with branches, and only running branches light up. Switch under **Settings → Leader Agent → Task board**; the choice is stored per instance.

## Install

### Web

For the web profile — the profile name must be `web`:

```sh
dsh plugin --profile web add dsh-leader-agent
dsh web
```

Requires dsh `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0`. Pinning, uninstalling, dev installs and no-profile runs: [Development](docs/development.md).

### Desktop install (separate profile)

The desktop app uses `$DSH_HOME/profiles/desktop`, which is separate from `web`: install the plugin in each profile you use. Both then behave the same (board and project tree included) and share sessions, projects and cards.

**GUI install:** open **Plugins** in the left SidePanel → **Add plugin** → enter `dsh-leader-agent` → **Install**:

<img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/main/docs/assets/readme/desktop-add-plugin.png" alt="Add plugin wizard: enter dsh-leader-agent" width="880">

**CLI install:** the system `dsh` refuses to manage the desktop profile; use the CLI bundled with the desktop app, and fully quit the app first (closing the window only hides it):

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add dsh-leader-agent
```

On Windows / Linux use the matching `runtime/cli/bin/dsh` inside the install directory; `DSH_HOME` must be absolute or start with `~/`. The app reads the profile only at launch, so one version is attached at a time. `npm run desktop` uses an isolated dev root and `npm run desktop:prod` a shadow of your real data; neither touches the live profile.

## Quick start

1. **Add a project**: open **Projects** in the left rail → **Add project** → pick a folder. The project is created and bound to a Leader; the project row is the entry point.
2. **Let the Leader explain itself**: a new Leader session shows a guide card above the composer. Click **How do I use this**, or just ask "how should I set this project up?".
3. **Follow its lead**: it reads the current folder and `AGENTS.md`, writes `LEADER.md` / `SLOTS.md` with the `init-leader-agent` skill when needed, then walks you through cards and dispatch.
4. **State a goal**: "land these ten workstreams this week". It opens the cards, dispatches workers, watches them finish and tells you which cards are ready for review.
5. **Customize**: `LEADER.md` holds the Leader prompt and orchestration rules, `SLOTS.md` the per-role worker prompts. Edit the files and the next request picks them up — no session rebuild.

One worktree per task is this repository's convention, not a requirement of the bundle. A worktree also needs its own instance and data root; see [Development](docs/development.md) and [project ownership](docs/architecture.md#项目与会话归属).

## How it runs

```text
you ──────▶ Leader (the leader session, sole commander of the project)
             │  create_card     record what to do and what "done" means
             │  spawn_worker    create a worker session, return immediately
             │  message_worker  deliver the first message — this starts the work
             ▼
      worker ─ worker ─ worker        each runs in its own project folder, in the background
             │                        (one worktree per task is the project convention)
             │  the turn ends and the mechanism settles it (workers do not report via tools)
             ▼
      Leader wakes up ──▶ board signals update ──▶ you open any worker and keep talking
```

The mechanism, not the prompt, guarantees this: **identity decides the tool surface** (the Leader gets `spawn_worker`, workers do not; the host trims it when the session is created); **completion is settled by the mechanism**, which wakes the Leader without polling; **workers are persistent root sessions** that cold-resume after a restart.

The costs are in [Known limitations](docs/limitations.md): background orchestration needs a long-lived host (headless cannot receive reports); the Leader can nudge but **cannot stop** a worker, so a truly stuck worker needs a human in its session; reports depend on the turn ending normally; the client is coupled to the host version.

## Common workflows

- **From a document**: settle the requirements in writing and hand it to the Leader. It follows `LEADER.md` to split cards, dispatch, and drive implementation / review / fixes; you make the calls.
- **From a PR**: develop in a normal session, open the PR, then hand it to the Leader for review and fix-ups.
- **Ask for status**: "report the current state — which PRs can merge, what needs my decision." It answers from cards, deliverables and CI.

## Design trade-offs

- **Routing uses a full model**: global context connects multiple PRs.
- **Cards describe tasks**: they fit non-coding work and Skills.
- **Workers never talk**: no channel; strong instruction-following makes cross-agent chatter a derailment risk.

## FAQ

<details>
<summary><b>Is this DeepSeek's Super-agent prototype?</b></summary>

No. [Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype) is a research prototype from the DeepSeek Harness team that watches one repository and spawns sessions from events — it is **not** an official DeepSeek product. This plugin does a different job: one Leader, one board, one person pushing many features in parallel. Both can live in separate profiles; running them together is not validated here.

</details>

<details>
<summary><b>What does it add over just opening a session?</b></summary>

A plain session is a full dsh agent session: it can run tools, edit files and develop. What it lacks is the orchestration layer: **cards** record the task and its acceptance; **persistent workers** run concurrently and can be taken over; **automatic reports** bring results back to the Leader when a turn ends; the **board** gives you the project-level view. For a one-off question, a normal session is simpler.

</details>

<details>
<summary><b>A worker is stuck — what can I do?</b></summary>

You can redirect it but **not stop it**: the host's subagent tools do not apply to these workers, and `interrupt_agent` even returns a false success. A truly stuck worker needs a human in its session. `read_worker_session` replays what it did without waking it, and 15 minutes without a report triggers a patrol reminder.

</details>

<details>
<summary><b>Does it touch my repository, sessions or host?</b></summary>

When worktrees are used, the executor creates them inside the project folder according to the project's convention; the bundle itself does not create worktrees. It neither modifies the host repository nor imports host internals. Cards, projects and slots live in their own store under `~/.dsh/dsh-leader-agent/`; no new session event types are added. The client bundle is coupled to the host version — read [Known limitations](docs/limitations.md) before upgrading dsh.

</details>

<details>
<summary><b>Which dsh version? Can I use headless or the SDK?</b></summary>

dsh `>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-rc.2 <0.4.0`. Background orchestration needs a long-lived host to receive reports: **web / desktop / sdk work, headless does not** — it is a one-shot CLI, and once the process exits nothing receives the reports.

</details>

<details>
<summary><b>Can I use it alongside Antumi or TaroBird?</b></summary>

Those are multi-agent workbenches that run dsh as one of their engines; this plugin is an orchestration layer **inside** dsh, so it only applies to the dsh environment they manage. The products differ, so use each for its own job. Stacking both in one environment is not validated here — back up the profile first.

</details>

## Development

```sh
npm run worktree:spawn <task>     # worktree + feature branch
cd .worktrees/<task> && npm run dev
npm run check                     # full gate
npm run e2e                       # browser e2e (real host + local mock)
```

Data roots, instance overrides, build contract and test policy are in [Development](docs/development.md); commands and repository rules are in [AGENTS.md](AGENTS.md).

## Contributing and community

Read [AGENTS.md](AGENTS.md) before changing code: worktree discipline, verification requirements and the documentation machinery all live there. The short path is `npm install` → `npm run check` → open a PR; commit messages are in Chinese, and non-trivial changes ship an `.agents/notes/` decision note in the same PR.

Users of the plugin and anyone interested in frontier agent development and multi-agent orchestration are welcome in the WeChat group:

<p align="center">
  <img src="https://raw.githubusercontent.com/fengshenx/dsh-leader-agent/94b3780161cdb311dc1a768af41b5913e5bdb770/docs/assets/readme/wechat-group.jpg" alt="dsh-leader-agent WeChat group QR code" width="320">
</p>

The QR code expires after 7 days and is refreshed.

## Docs

| Document | Contents |
|---|---|
| [AGENTS.md](AGENTS.md) | Repository rules and the task-indexed reading list |
| [docs/getting-started.md](docs/getting-started.md) | Walkthrough: prerequisites, adding a project and Leader, the two project files, one card from creation to drill-down |
| [docs/usage.md](docs/usage.md) | User manual: projects, dispatch, cards, board, slots and manuals |
| [docs/architecture.md](docs/architecture.md) | Layers, runtime model, data flow, persistence layout, host contract points |
| [docs/limitations.md](docs/limitations.md) | The complete list of known limitations |
| [docs/development.md](docs/development.md) | Dev environment, instances, build contract, test policy |
| [docs/capability-gaps.md](docs/capability-gaps.md) | What the host cannot do, with evidence (read before host-side work) |
| [docs/e2e-testing.md](docs/e2e-testing.md) | Browser e2e lane and manual visual review |
| [growing/](growing/) | Growth assets: cases, copy, sources; media lives on OSS |
| [.agents/notes/](.agents/notes/) | Decision memory for non-trivial changes |
| [.agents/skills/leader-mode/](.agents/skills/leader-mode/) | Protocol layer: dispatch, hand-off, scheduling, card upkeep, review verdicts |

## Credits

The design was informed by **Cursor's Project implementation** and **PStack's orchestration**: projects as first-class entities, sessions and deliverables grouped by project, and the "leader dispatches / executor reports / delivery board" spine.

The session tab bar follows [dsh-session-tabs](https://github.com/QIN-SMART/dsh-session-tabs) (MIT) for main-panel placement and tab persistence; the full third-party list is in [THIRD_PARTY_LICENSE](THIRD_PARTY_LICENSE).

Thanks also to the **DeepSeek Harness team**: the plugin contract, and the engineering practices around concurrent worktrees, agent notes, progressive disclosure in AGENTS.md and documentation anti-rot that this repository mirrors.

## License

[MIT](LICENSE)

Third-party licenses: [THIRD_PARTY_LICENSE](THIRD_PARTY_LICENSE).
