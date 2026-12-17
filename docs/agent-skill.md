# Driving the tool from an agent

In **host mode** the agent that runs the tool is its AI: no provider, model or key to configure, and the model that answers is the one already active in the agent's session. It works the same in any agent that can run shell commands and read and write files, OpenCode included.

The agent skill that drives the tool is published in [agent-toolkit](https://github.com/drobinetm/agent-toolkit) (canonical source, also listed on [skills.sh](https://www.skills.sh/drobinetm/agent-toolkit/release-cherry-pick)); [`skills/release-cherry-pick/SKILL.md`](../skills/release-cherry-pick/SKILL.md) in this repository is a copy of it and must follow it. Install it for your agent:

```bash
npx skills add drobinetm/agent-toolkit --skill release-cherry-pick -a claude-code   # or: -a opencode, -a codex
```

Or copy the folder by hand: Claude Code `.claude/skills/release-cherry-pick/` (`~/.claude/skills/` for all projects), OpenCode `.opencode/skills/release-cherry-pick/` (`~/.config/opencode/skills/` for all projects), or `.agents/skills/` for the agents that read that path.

When the user gives a **file with the tasks** (one "TASK-ID: description" per line), the skill passes it as is with `--file <path>` instead of `-b`, so the plan, the run and the summary cover every task of the file; the description of each line is the MR title unless `--title` overrides it.

The flow the skill runs: `release-cherry-pick release -b <TASK> --plan --json` (read-only) → an answers file → `release-cherry-pick release -b <TASK> --ai-mode host --json --answers <file>` in the background (`--host-agent` only when the team asks to name the agent in the MR) → the agent answers each `request-<n>.json` with a `response-<n>.json`. Nothing is pushed without `--push`. Before releasing, the skill asks whether to use Zoho (optional) and shows the plan for approval, and the user approves anything that changes something. The plan checks what the task's hunks need: a class, a Blade component or view, or a config file that is not on the base and that only other commits of the source branch add (for example a base refactor the task was built on). When something is missing the plan lists it under `prerequisites` (who introduced it, the branches that carry it, a release that already carries it) and the task is `blocked-dependency` (with each branch's staging and MR state and the order to release) and the real run stops with the task BLOCKED before creating anything, telling you what to release first; `--answers` `prerequisites@TASK` = `include` takes the providing files along. Full contract: [`docs/host-mode.md`](host-mode.md).

When `release.useArbiter` is true in the repository's config (`release-cherry-pick config --show`), the skill runs `release-cherry-pick arbiter -b <branch>` in the plan and uses the `arbiter` field of every request (the tool fills it in) before it decides a region: see [Develop as the arbiter of conflicts](configuration.md#develop-as-the-arbiter-of-conflicts).

See also [host-mode.md](host-mode.md) for the complete contract.

[← Back to the documentation index](README.md)
