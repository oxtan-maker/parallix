# Operator setup

This guide takes you from nothing to a first landed mission. After that it covers only the decisions you need to make and what to do when something stops.

For exact flags, run `px --help`. For every setting, see the [configuration reference](config.md).

## Before you start

This guide assumes Linux. You need:

- Git, and a repository with at least one commit on `main` or `master`
- Node.js 22.23.1 or newer
- `flock`, which is part of util-linux and already present on most distributions
- [Bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`), which keeps an agent inside its own mission
- at least one coding agent, installed and signed in by following its own instructions: Codex, Claude Code, Qwen Code, Mistral Vibe, OpenCode or Pi

A second agent is worth having. It lets one agent review another's work and gives Parallix somewhere to go when the first hits a usage cap.

tmux is optional and lets you attach to an agent's terminal.

If you can't install Bubblewrap, use Codex or Qwen Code, which have a sandbox of their own. You can run the other agents without one by setting `PARALLIX_NO_BUBBLEWRAP=1`, but they can then change anything your user account can.

## Install

```sh
npm install -g @magnusekdahl/parallix
eval "$(px shell-init bash)"
```

The second line lets `px` move your shell into a mission's folder. Add it to `~/.bashrc` to keep it, and use `zsh` in place of `bash` if that is your shell.

In your repository, check that everything is in place:

```sh
px verify-env
```

## Land your first mission

You don't need a configuration file for this. Pick something small, and start from a clean checkout of `main`/`master`.

**1. Describe the work.**

```sh
px draft "Fix the typo in the greeting"
```

Parallix gives the mission an ID such as `px-0001`, creates a branch and a separate folder beside your repository, and has an agent write the plan. No code changes yet.

You can also start from something that already exists:

| You have | Run |
|---|---|
| A Backlog.md task | `px draft task-42` |
| A mission saved on the board | `px draft px-0042` |
| A task in a file | `px draft "$(cat task.md)"` |

To paste a task from another tracker, open `px web`, choose **Create new mission** and draft it from there.

**2. Read the plan.** Move into the mission's folder if your shell isn't already there, then run:

```sh
px status
```

Check the goal, the scope, the success criteria and the checks. Everything later is judged against them, so this is the cheapest moment to correct a misunderstanding.

**3. Let the agents work.**

```sh
px active
```

An agent implements the plan. Other agents then review the result, and anything they find goes back to be fixed. You can leave this running.

**4. Look at the result.**

```sh
px status
px diff
```

`px diff` needs a diff tool set up in Git, such as delta or difftastic. It shows only this mission's change. If something is wrong, say so and continue:

```sh
px review --submit-review request-changes --message "The greeting is still wrong in the footer"
px review
```

You can also [change it yourself](#you-want-to-change-or-land-it-yourself).

**5. Land it.**

```sh
px integrate
```

This records your approval and puts the change on `main`/`master` as one commit. If that branch has moved on, Parallix rebases the mission first and has an agent resolve any conflicts. It then removes the mission's branch and folder. Pushing it to your remote is up to you.

## Decide how you want to work

Parallix runs without configuration, but you should settle the first two decisions before you rely on it.

### Which checks must pass

Until you say otherwise, only the checks written into each mission run. Your own test suite does not.

Create `workflow.config.json` in the root of your repository and put in the commands you already use:

```json
{
  "adapters": {
    "draft": { "preDraftCommand": "npm ci" },
    "gates": {
      "preHandoff": [{ "key": "unit", "command": "npm test" }],
      "preIntegration": [{ "key": "full", "command": "npm run test:all" }]
    }
  }
}
```

- `preDraftCommand` prepares each new mission folder, for example by installing dependencies.
- `preHandoff` runs before review. Put fast tests here.
- `preIntegration` must pass before landing. Put slow tests here.

Commit the file before you draft, because each mission starts from what is committed. `px config` shows what Parallix understood; one invalid setting makes it ignore the whole file. See [lifecycle gates](config.md#lifecycle-gates).

To keep landing fast, Parallix doesn't repeat your tests after a clean rebase. Let the CI on your remote test the combined code before you release it.

### Which agents may do what

The first time you draft, Parallix writes `config/agents.json` with the agents it found. To make your own choice:

1. In `config/agents.json`, list who may draft, implement and review.
2. In `workflow.config.json`, name a model for every agent you listed, under `adapters.agents.models`.
3. Commit both files together. If a listed agent has no model, every new mission is refused.

Allow at least two agents to review. With only one, the author's own agent ends up reviewing its work in a fresh session.

See [agents](config.md#agents), including how to use local models.

### How much may run at once

There are no limits by default. If local models or test runs slow your machine down, set a limit, and the rest wait for a free slot:

- `adapters.agents.maxConcurrentCustom`: how many local agents may run at once
- `adapters.gates.maxConcurrent`: how many test runs may run at once
- `adapters.agents.replicaPools`: how many sessions each GPU server takes, if you run Pi against several. A session returns to the same server when there is room.

You can also limit only the heavy tests, such as a full suite that uses every CPU core, and let the light ones run freely. This takes two steps: declare a resource with a number of slots, then mark each test that needs it. A test you don't mark never waits for a slot.

```json
{
  "adapters": {
    "gates": {
      "resources": { "cpu": 1 },
      "preIntegration": [
        { "key": "full", "command": "npm run test:all", "resource": "cpu" }
      ]
    }
  }
}
```

Here only one full suite runs at a time, across all missions. The name `cpu` is your own choice; Parallix counts slots and doesn't measure CPU use.

See [agents](config.md#agents) and [lifecycle gates](config.md#lifecycle-gates).

### Where you review

`px diff` is enough to begin with. If you want pull requests with comments, follow [Forgejo setup](forgejo-setup.md).

Don't run `px setup` unless you want Forgejo. It turns Forgejo on in the configuration even if you decline to set it up.

### Faster checks of fixes

Parallix can use Jev, a hosted classifier, to settle the clear cases when a fix is reviewed again. Export `OPENROUTER_API_KEY` in the shell where you run `px` to turn it on. Your code changes are then sent to TypeSafe through OpenRouter. Without a key, a general reviewer does all reviews.

See [decision provider setup](config.md#decision-provider-setup) and [how well it works](https://oxtan-maker.github.io/parallix/articles/jev-review-evidence/).

### Your own instructions

Tell agents how your team works by writing it in a file in your repository and naming the file in `workflow.config.json`:

- `adapters.prompts.override`: used for planning, implementing, reviewing and fixing
- `adapters.prompts.reviewOverride`: used for reviews instead, if you want them to have their own

Your file replaces Parallix's default advice. The rules a mission depends on always stay. See [prompts](config.md#prompts).

### Working from another branch

Run `px draft` while you are on that branch. The mission lands back on it, not on `main`/`master`.

If you have only one checkout and it isn't on `main`/`master`, tell Parallix where it is first:

```sh
export PRIMARY_WORKTREE=/path/to/your/repository
```

### More than one repository

Give each repository its own `PARALLIX_HOME`, a folder where Parallix keeps its data. Mission IDs start from `px-0001` in every repository and clash if they share one.

## Day to day

| To | Run |
|---|---|
| See all missions and what needs you | `px` or `px web` |
| See one mission | `px status <id>` |
| Have stuck missions worked on while you are away | `px lead` |
| See throughput, bottlenecks and models | `px stats` |
| Watch an agent's terminal | `px attach <id>` |
| Check whether a mission is ready to land | `px integrate <id> --dry-run` |

`px lead` keeps going until you stop it or nothing is left to do. It never lands anything.

Before a review, Parallix commits everything in the mission's folder, including files Git isn't tracking yet. Don't leave notes or secrets there.

## When something stops

Start with `px status <id>`. It says why the mission stopped and what to run next. The cases below are the ones where you may need more than that.

### A mission or review is stuck

Run `px review <id>`. It picks up a review that was interrupted, repaired by hand or stopped at its action limit.

If an interrupted or rejected repair moved HEAD and has no complete stored answer, running `px review <id>` directly retries the original repair once. Add `--implementer codex` to select Codex. Each attempt counts even if launch fails. Automatic and nested runs follow the verification policy. Repairs still need independent review.

Use `--dry-run` to check for a stored answer. Resume records a complete answer without launching again or changing its author, even after a storage failure. If the commit changed after submission, restore the submitted candidate and resume. Clear any reported publication blocker first. A rebase alone cannot count as a fix. Change the reviewed content or explain your disagreement.

When reviewers share an ID, answer each stored finding separately in `px resolve`, for example `codex:F47` and `custom:F47`. An extra bare `F47` is rejected. Include `TESTS` when requested.

If the command finishes but the status hasn't changed, and the review is still waiting for a fix, start the implementer again:

```sh
px active <id> --implementer <agent>
```

### The plan itself was wrong

An agent can stop and report that the plan can't be met as written. Only you can clear that.

- **The agent is right:** correct the plan, then run `px review` from the mission's folder.
- **The agent is wrong, or you have already decided:** use `px checkpoint correct-invalid-contract`. See `px checkpoint --help`.

### The approval no longer counts

This happens when the change was altered after it was approved.

- If only the test results are out of date, `px integrate <id>` runs the tests again and then lands.
- Otherwise run `px review <id>` to have the current version reviewed.

To withdraw an approval you don't trust, request changes as in step 4 above.

### Landing is blocked by your own checkout

`px integrate` stops if your checkout has unresolved conflicts, an unfinished rebase, or edits to the same lines as the mission. It names the files and the commands to look at them, and changes nothing.

Resolve them, then check:

```sh
px integrate <id> --dry-run
```

Other uncommitted work is set aside in a Git stash and put back afterwards. If putting it back fails, the change has still landed and the stash is kept. Compare it with your files before you drop it.

### It landed, but the cleanup didn't finish

```sh
px integrate <id> --recover-landed
```

### You want to change or land it yourself

Stop the agents, then edit the files in the mission's folder:

```sh
px stop <id>
```

To hand it back, run `px review <id>`. It commits your edits and continues with the review.

To land it without Parallix, commit your edits in the mission's folder, then run this in your own checkout. The `Task:` line is how Parallix recognises the mission.

```sh
git merge --squash mission/<id>
git commit -m "Fix the greeting" -m "Task: <id>"
px integrate <id> --recover-landed
```

The last command closes the mission and removes its branch and folder. It works once the mission has been started with `px active`. If Git refuses the merge because of an untracked `config/agents.json`, move that file away first.

### An agent can't sign in

Sign in again by running the agent yourself, outside Parallix.

### You want to start over

```sh
px cancel <id> --yes
```

This can't be undone. It removes the mission but keeps its cost and usage. The branch and folder stay until you run the cleanup command it prints.
