# Mastra Factory (self-hosted)

## The boards

The factory has five boards. They are defined in code in `src/mastra/boards/`. Every time the server starts, it writes these boards into every project with `factory.upsertBoard()`. This means any change you make to a board in the Factory UI is lost at the next restart. Always change boards in the code. See [Change the factory](#change-the-factory).

| Board | Key | Code | What goes on it |
| --- | --- | --- | --- |
| [Main](#the-main-board) | `work` | `boards/main.ts` | Issues for the minor release we are building now. A person adds each issue to the board by hand. |
| [Automations](#the-automations-board) | `automations` | `boards/automations.ts` | Issues that the factory files by itself, such as flaky E2E tests, and Trivy issues from opencrvs/security. |
| [Release](#the-release-board) | `release` | `boards/release.ts`, `release/` | A release issue, such as `Release 2.1.5` with the label `release`. Creating it starts the release pipeline. |
| [Hotfix](#the-hotfix-board) | `hotfix` | `boards/hotfix.ts`, `hotfix/` | Issues with a label such as `hotfix:2.0.x`, in opencrvs-core and opencrvs/security. The board exists only when `FACTORY_HOTFIX_LINES` is set. |
| [Renovate](#the-renovate-board) | `renovate` | `boards/renovate.ts`, `renovate/` | Security pull requests of Renovate in opencrvs-core. An agent gives a verdict: merge now, merge later, close or needs a person. Code then closes the pull request, or asks a person in Slack to merge it. Intake routes must bring the pull requests to the board. |

```mermaid
flowchart TD
  start([A new issue]) --> q1{"Did an automated check file it? For example flaky-e2e or a Trivy scan"}
  q1 -->|yes| automations[Automations board]
  q1 -->|no| q2{"Is it a release issue, for example Release 2.1.5 with the label release?"}
  q2 -->|yes| release["Release board: starts the release pipeline"]
  q2 -->|no| q3{"Does it fix a release line that is already out? It has a label such as hotfix:2.0.x"}
  q3 -->|yes| q4{"Is it a vulnerability that is not public yet, filed in opencrvs/security?"}
  q4 -->|yes| security["Hotfix board, security mode"]
  q4 -->|no| hotfix[Hotfix board]
  q3 -->|no| main["Main board: a person adds it when it is for the minor release we are building now"]
```

Intake routes decide which board an issue goes to. They are stored in the project, not in the code. Set them in the Factory UI (Settings › Work Intake) or with `POST /web/factory/projects/<project>/intake-routes`. Test each route with `POST .../intake/test`.

How to read the diagrams:

- A rectangle is a stage where an agent works.
- A rounded box is a stage where the card waits for a person or for GitHub.
- A thick arrow is a step that only a person can take.

On every board, people review and merge all pull requests. The factory never merges a pull request. A person can move a card to another stage at any time, if the board allows that move.

On every board, each pull request that the factory opens gets a person as its assignee (`pull-request-assignee.ts`). The factory picks the first of these that has a GitHub login with access to the repository:

1. the last person who moved the card or approved a plan or run on it,
2. the person who added the label that brought the issue into Intake (Factory does not record this, so the factory reads the label events of the issue on GitHub),
3. the person who started the card's session,
4. the person who opened the issue.

Bots never count. A card that an automated input filed (the Automations board) gets an assignee only when a person moved it or approved a run on it. Factory knows people by their WorkOS user, so it finds their GitHub login in `FACTORY_GITHUB_LOGINS` (`<WorkOS user id>=<GitHub login>`) or in their GitHub sign-in identity in WorkOS.

### The Main board

The Main board is for everyday work on the minor release we are building now. A person picks an issue for that release and adds it to the board. This board is Factory's standard Work board without the Triage stage. Nothing starts by itself, and a person must approve every plan.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person starts the work| planning[Planning]
  planning ==>|a person approves the plan| execute[Building]
  execute -->|the agent opens the pull request| review[Review]
  review -->|changes requested| execute
  review ==>|a person merges the pull request| done([Done])
  intake & planning & execute & review -.-> canceled([Canceled])
```

1. **Intake**: the issue waits here until a person starts the work.
2. **Planning**: the agent writes a plan. A person approves it or asks for changes.
3. **Building**: the agent makes the change and opens a pull request. It asks the person who approved the plan to review it (`approver-review.ts`).
4. **Review**: the agent reviews the pull request. If it asks for changes, the card goes back to Building.
5. **Done**: a person merged the pull request.

In Building and Review, the agent also writes and checks the `CHANGELOG.md` entries of opencrvs-core with the skill `opencrvs-changelog` (`MAIN_INSTRUCTIONS`).

If `FACTORY_ISSUE_PROJECT` is set (for example `opencrvs/4`), the factory also updates the Status of the issue on that GitHub project (`issue-status.ts`):

- In Development, when the card enters Building.
- In Code Review, when the pull request is ready for review.
- Ready for release, when the pull request is merged.

### The Automations board

The Automations board is for issues that the factory finds and files by itself. Automated checks look for problems, and file each problem as an issue with the tool `fileFinding` (`findings/`). The issue author is the GitHub App `opencrvs-factory[bot]`. These checks do not use an AI model. Today there is one check, flaky-e2e (`flaky-e2e/`), which runs once a day. Trivy issues from opencrvs/security also come to this board (see [Trivy issues](#trivy-issues)).

On this board, every stage starts by itself and the agent approves its own plan. A card goes all the way to an open pull request without a person. A person still reviews and merges the pull request.

```mermaid
flowchart LR
  intake([Intake]) -->|the input gate adds factory:start| triage[Triage]
  triage -->|triaged| rootCause[Root cause]
  rootCause -->|root cause found| planning[Planning, approves its own plan]
  planning --> execute[Building]
  execute --> review[Review]
  review -->|changes requested, first time| execute
  review -->|changes requested, second time| needsPerson([Needs a person])
  review ==>|a person merges the pull request| done([Done])
  triage -->|already fixed| done
  triage -->|duplicate or not a problem| canceled([Canceled])
  rootCause -->|cannot reproduce| needsPerson
  needsPerson ==>|a person decides| intake
```

1. **Intake**: the card waits here. The input gate (`input-gate.ts`) makes sure that each check has only a few cards in progress at a time: at most `FACTORY_INPUT_MAX_ACTIVE` (default 1). A card counts as in progress while an agent works on it, or while it has an open pull request. When there is room, the gate adds the label `factory:start` to the oldest waiting issue, and an intake route moves the card to Triage. To stop a check, add its name (or `all`) to `FACTORY_INPUTS_OFF`. Its cards then stay in Intake.
2. **Triage** (`opencrvs-triage`): the agent looks at the issue. It can close it if the problem is already fixed or is a duplicate.
3. **Root cause** (`opencrvs-root-cause`): the agent reproduces the problem with a failing test and finds the cause.
4. **Planning**: the agent writes a plan, approves it, and posts it as a comment on the issue.
5. **Building**: the agent makes the fix and opens a pull request. It writes the description with `opencrvs-pr-description`.
6. **Review**: the agent reviews the pull request with `opencrvs-review-checklist`. The first time it asks for changes, the card goes back to Building. The second time, the card goes to Needs a person.
7. **Needs a person**: the agent could not continue. A person decides what to do next.

The agents also learn as they go. When a missing or wrong fact cost them time, they add the fact to the best matching docs file (`AGENTS.md`, `CONTEXT.md`, `docs/coding-standards/`, `docs/adr/` or `.claude/skills/`) in the same pull request.

These issues have no `source:` or `kind:` labels. The intake routes recognise them by their author. The input gate looks up which check filed an issue in the findings table. The agents read the kind of problem in the `## Source` section of the issue.

#### Trivy issues

The workflow `trivy-scan.yml` in `opencrvs/security` scans opencrvs-core and its images. It files one issue for each fix, with the label `trivy`. The factory treats these issues as a check called `trivy`. Because `fileFinding` does not file them, the factory recognises them by their repository and label (`trivy/issues.ts`), not by their author.

- The input gate starts them like any other check. `FACTORY_INPUTS_OFF=trivy` keeps them in Intake.
- The skill `opencrvs-trivy` has the rules for each stage. The issue is private, but the pull request in opencrvs-core is public. So the pull request only mentions facts that are already public.
- If anyone can reach the vulnerability without logging in, Triage sends the card to **Needs a person** before anything becomes public. If Renovate already has a pull request for the same update, Triage leaves the card in Intake.
- `trivy/rules.ts` attaches the opencrvs-core pull request to the card. Without this rule, the pull request would get its own card on the Main board, because it is in a different repository than the issue.

An admin must add these intake routes to the project (`POST /web/factory/projects/<project>/intake-routes`). Without them, no Trivy issue reaches the board. Test each route with `POST .../intake/test`.

```json
{ "name": "Trivy issues go to the Automations board", "on": ["work_item.opened"],
  "when": { "operator": "AND", "conditions": [{ "field": "item.labels", "operator": "in", "value": ["trivy"] }] },
  "target": { "boardKey": "automations", "phaseKey": "intake" } }
```

```json
{ "name": "The input gate starts a Trivy issue", "on": ["work_item.updated"],
  "when": { "operator": "AND", "conditions": [
    { "field": "event.labels.added", "operator": "in", "value": ["factory:start"] },
    { "field": "item.labels", "operator": "in", "value": ["trivy"] }] },
  "target": { "boardKey": "automations", "phaseKey": "triage" } }
```

### The Release board

The Release board runs patch and minor releases of opencrvs-core, together with the matching release of opencrvs/infrastructure.

To start a release, create an issue in opencrvs-core called `Release X.Y.Z` (for example `Release 2.1.5`) and give it the label `release`. This puts the issue on the Release board and starts the release pipeline. The tickets in the release are the issues in the GitHub milestone `X.Y.Z`. Those tickets stay on their own boards.

All agent stages on this board share one session, so the agent in Release remembers what it found in Prepare.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person| prepare[Prepare]
  prepare -->|ready| releasePr[Release pull request]
  prepare -->|blocked| needsPerson([Needs a person])
  releasePr -->|opened| waitingForReview([Waiting for review])
  waitingForReview -->|people merge the release pull request| waitingForGo([Waiting for go])
  waitingForReview -->|closed without merging| needsPerson
  waitingForGo ==>|a person gives the go| release[Release]
  release -->|released| verify[Verify]
  release -->|stopped| needsPerson
  verify -->|all checks pass| followUp([Follow-up])
  verify -->|a check fails| needsPerson
  followUp ==>|a person| done([Done])
  needsPerson ==>|a person fixes the problem| prepare
```

1. **Prepare** (`opencrvs-release-prepare`): the agent checks that the release is ready. It does not change anything. It checks:
   - the version and the branch `release/X.Y.x`.
   - the version files. These are the files that `init-release.yml` updates when a release line starts: `version` and `appVersion` in each `charts/*/Chart.yaml`, the image tags in the `values.yaml` files of the charts, and the default versions in the countryconfig-template Tiltfile (`release/scope.ts`).
   - the Status of each ticket on the IET (opencrvs/14) and Core (opencrvs/4) projects. A ticket is done when its Status is Completed on both.
   - the changelog section, CI and the toolkit.
   - the opencrvs/infrastructure release: its branch, `package.json`, version files (`release/infrastructure-versions.ts`), changelog section and draft release.

   A missing changelog entry does not stop Prepare. The next stage adds it.
2. **Release pull request** (`opencrvs-release-pull-request`): the agent writes a changelog entry for each done ticket that does not have one. It never writes a Security entry and never changes an entry that a person wrote. The tool `release_pull_request` commits the entries to a new branch `release-pr/X.Y.Z`, made from the latest `release/X.Y.x`. If no entries are missing, the commit is empty. Either way, there is always a pull request, so people can review the changelog and the changes in the release. The agent opens the pull request with `gh pr create`, so that Factory links it to the card.
3. **Waiting for review**: people review and merge the release pull request. `release/rules.ts` links the pull request to the card, and moves the card to Waiting for go when the pull request is merged.
4. **Waiting for go**: only a person can move the card to Release. That move is the "go" for the release.
5. **Release** (`opencrvs-release`): the agent publishes the release. See the diagram below. It stops before publishing the toolkit or creating tags if any of these is true:
   - someone changed the release branch after the release pull request was merged (the toolkit pin commit is allowed).
   - a version file does not have the release version.
   - the opencrvs/infrastructure release is not ready.
6. **Verify** (`opencrvs-release-verify`): the agent checks the workflows that ran on the tag, the images, the npm packages, the release notes and the infrastructure release. It also drafts the release announcement. It does not change anything.
7. **Follow-up**: people merge the release notes pull request, publish any security advisories, post the announcement and close the release issue.

```mermaid
sequenceDiagram
  actor Person
  participant Agent as Release agent
  participant Actions as GitHub Actions
  participant Infra as opencrvs/infrastructure
  participant Core as opencrvs-core
  participant Docs as opencrvs/documentation
  Person->>Agent: moves the card to Release (the go)
  Agent->>Actions: starts publish-toolkit-to-npm.yml
  Person->>Actions: approves the npm-publish environment
  Actions->>Core: pins countryconfig-template on release/X.Y.x
  Agent->>Infra: tags vX.Y.Z on the latest commit of its release branch
  Agent->>Core: tags vX.Y.Z on the latest commit of release/X.Y.x
  Note over Agent,Core: publishes both draft releases, core with its changelog section
  Agent->>Core: closes each done ticket, then the milestone
  Agent->>Docs: opens the release notes pull request
```

The agent tags opencrvs/infrastructure first. When the core release is published, `init-release.yml` in core moves the infrastructure branch on to the next patch version. Also, create-countryconfig only uses vX.Y.Z when that tag exists in both repositories.

A ticket that is not done stays open, and so does the milestone.

The tools for this board are in `release/`. A tool that changes something only works for the agent of a release card in the right stage. In opencrvs-core, the factory only writes to `release-pr/...` branches. To start the toolkit workflow, the GitHub App needs the permission Actions: write. Without it, the agent asks a person to start the workflow by hand.

### The Hotfix board

The Hotfix board runs hotfixes for opencrvs-core: a fix to an older release line that is already out. It is on only when `FACTORY_HOTFIX_LINES` is set (for example `2.0.x,2.1.x`). At start, `index.ts` checks that these lines and their branches exist. If they do not, the board is not written.

```mermaid
flowchart LR
  intake([Intake]) --> check[Check]
  check -->|wrong version label| canceled([Canceled])
  check -->|correct| planning[Planning, approves its own plan]
  planning --> execute[Building]
  execute -->|opens the original pull request| review[Review]
  review -->|changes requested| execute
  review ==>|a person merges the original pull request| forwardMerge[Forward merge]
  forwardMerge -->|forward-merge pull requests are open| merging([Waiting for merges])
  merging -->|every pull request is merged| done([Done])
  merging -->|a pull request is closed without merging| needsPerson([Needs a person])
```

The fix goes into the oldest line that needs it first. Then the factory copies it forward to each newer line and to `develop`:

```mermaid
flowchart LR
  fix[hotfix/14194-20x] -->|original pull request| line20[release/2.0.x]
  line20 -.->|cherry-pick -x| into21[hotfix/14194-into-21x]
  line20 -.->|cherry-pick -x| intoDevelop[hotfix/14194-into-develop]
  into21 -->|forward-merge pull request| line21[release/2.1.x]
  intoDevelop -->|forward-merge pull request| develop[develop]
```

1. A hotfix issue has one label for the oldest supported line that needs the fix, for example `hotfix:2.0.x`. An intake route sends it to **Check**.
2. **Check**: the agent checks the label. If the issue has no version label, more than one, or a version that is not supported, the agent explains why on the issue and moves the card to **Canceled**. Otherwise the card goes to **Planning**. The agent approves its own plan, and Building starts by itself.
3. **Building**: the agent opens the original pull request from `hotfix/<issue>-<line without dots>` (for example `hotfix/14194-20x`) into `release/<line>`. It includes a `CHANGELOG.md` entry. **Review** then reviews it.

   Before it pushes, the factory creates the hotfix branch as a linked branch of the issue (`hotfix_prepare_branch`). This is the only way to link a pull request into a release branch to the issue. GitHub reads `Fixes #<issue>` only for pull requests into the default branch, and it has no API to link a pull request by hand. GitHub also cannot link a branch that already exists. Linked branches are a public preview feature of GitHub.
4. **Forward merge**: when a person merges the original pull request, the card moves here. The agent copies the commit with `git cherry-pick -x` to each newer supported line and to `develop`, fixes any conflicts, and opens one pull request for each (`hotfix/<issue>-into-21x`, `hotfix/<issue>-into-develop`).
5. **Waiting for merges**: the card waits until all pull requests are merged, including the one into `develop`. Then it moves to **Done**. If a person closes a pull request without merging it, the card goes to **Needs a person**.
6. **Release**: to release a line, click **New card** on the Hotfix board, name the card `Release <line>` (for example `Release 2.0.x`), and move it to **Release**. The agent checks the version, the tag, the draft release and `CHANGELOG.md`. Then it creates the tag `v<version>`, publishes the draft release with the notes from `CHANGELOG.md`, and opens a release notes pull request in the documentation repository. After that, `init-release.yml` starts the next patch, and GitHub CI builds the packages and images.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person adds a Release line card| release[Release]
  release -->|released| done([Done])
  release -->|stopped| needsPerson([Needs a person])
```

How the cards move: `hotfix/rules.ts` replaces Factory's rules for merged and closed pull requests, for cards on this board only. It finds the pull requests on GitHub by their branch names. These rules only run for pull requests that Factory has linked to the card. For a pull request in another repository, Factory only makes that link when the `gh pr create` command printed exactly one pull request URL. That is why the skills tell the agent to open each pull request with its own command. As a backup, `hotfix/sweep.ts` checks the pull requests of every card in Waiting for merges every 10 minutes, and makes the move that the rules would have made.

The agent tools are in `hotfix/tools.ts`: `hotfix_check_issue`, `hotfix_prepare_branch`, `hotfix_status`, `hotfix_skip_target`, `hotfix_release` and `hotfix_release_notes`. In security mode there are also `hotfix_save_patch` and `hotfix_disclose`. A tool that changes something only works for the agent of the right card in the right stage.

#### Security mode

A hotfix issue in `opencrvs/security` is a vulnerability that is not public yet. The board handles it as a security card. Nothing about the fix becomes public until a person moves the card to **Disclose**, just before the release.

```mermaid
flowchart LR
  check[Check] --> planning[Planning]
  planning --> execute[Building, in opencrvs-embargo]
  execute --> embargoReview([Waiting for review])
  embargoReview ==>|a person merges the original pull request| forwardMerge[Forward merge, in opencrvs-embargo]
  forwardMerge --> merging([Waiting for merges])
  merging -->|last private pull request merged| disclosureWait([Waiting for disclosure])
  disclosureWait ==>|a person, when we are ready to release| disclose[Disclose]
  disclose -->|public pull requests are open| merging
  merging -->|last public pull request merged| done([Done])
  execute & forwardMerge -->|branch sync has conflicts| needsPerson([Needs a person])
  needsPerson -->|a person merges the sync pull request| execute
```

1. The issue has a label such as `hotfix:2.0.x`, as in opencrvs-core. The intake route sends it to **Check**.
2. **Planning**: the plan lists the work for each target: the line, each newer line, and `develop`. The agent approves its own plan.
3. **Building**: the agent opens the original pull request in the private repository `opencrvs/opencrvs-embargo`, into `release/<line>`.

   The release branches and `develop` in the embargo repository are copies of the same branches in opencrvs-core. Before the factory creates a branch, it brings the embargo branch up to date with the public one:
   - Normally it replaces the embargo branch with the public branch. It uses a force push with a lease, so GitHub refuses the push if the branch changed since the check.
   - If the embargo branch has a factory fix whose public pull request is not merged yet, replacing the branch would lose that fix. So the factory merges the public branch into the embargo branch instead, and pushes without force. This merge commit never becomes public, because the disclosure only takes the changes of the merged embargo pull requests.
   - If that merge has conflicts, the agent fixes them, pushes the result to `sync/<issue>-<base without dots>-<core head>`, and opens a sync pull request into the embargo branch. The card goes to **Needs a person**. While a sync pull request is open, the factory does not create branches from that base. A person must merge the sync pull request with a merge commit. A squash or a rebase would leave the embargo branch without the latest public commit. When it is merged, `hotfix/rules.ts` moves the card back to Building or Forward merge. The 10-minute sweep does not make this move.

   The embargo pull request is private, so its title and description can describe the vulnerability and show the proof. The `CHANGELOG.md` entry and code comments must not, because the diff becomes public at disclosure. Commit messages also stay neutral, as an extra safety step.

   A change to a public repository that has no private copy (`FACTORY_HOTFIX_PATCH_REPOSITORIES`) is saved on the security issue as a patch (`hotfix_save_patch`).
4. **Waiting for review**: Factory normally links a pull request to a card only when both are in the same repository. So the rule `pullRequestOpened` in `hotfix/rules.ts` links every pull request of a security card (private and public) to the card. A security card skips **Review**: Factory starts the review session in the repository of the issue (`opencrvs/security`), where the pull request is not, so the session cannot check it out, and none of its commands work. The agent reports the outcome `embargo-review` instead of `review`, and the rule sends Factory's own move to Review to **Waiting for review** too. There Claude Code and people review the pull request on GitHub. The release branches have no `claude-review.yml`, so the factory starts the Claude review with the comment `@claude review` (`claude-review-request.ts`). To have the agent change the fix, move the card back to **Building**. When a person merges the pull request, the card goes to **Forward merge**. **Forward merge** works the same as for a normal hotfix, but in the embargo repository. It also does any extra work that the plan lists for a target, for example a codemod on `develop`.
5. **Waiting for disclosure**: when all pull requests in the embargo repository are merged, the card waits here.
6. **Disclose**: when we are ready to release, a person moves the card here. The agent records the disclosure on the security issue and opens the public pull requests:
   - in opencrvs-core, from `security/<issue>-<base without dots>` (for example `security/137-20x`), with the changes of the merged embargo pull requests.
   - in the patch repositories, from the saved patches.

   Each public pull request has one commit with a neutral message, such as "Security fix for 2.0.x", and keeps the author of the fix (`neutralCommitCommand()` in `hotfix/tools.ts`). No title, commit message, branch name or pull request number from the embargo repository becomes public. The public pull requests do not describe the vulnerability.
7. **Waiting for merges**: the card goes to **Done** when people have merged all public pull requests. Then release the lines and publish the security advisory. The factory never publishes an advisory.

Before you use security mode:

- Link `opencrvs/opencrvs-embargo` to the Factory project, with the sandbox environment on. Otherwise Factory does not send events from the embargo pull requests to the card. Also link the patch repositories, so the board sees when their public pull requests are merged. If you do not, move the card to Done yourself.
- Create the `hotfix:<line>` labels in `opencrvs/security`.
- The GitHub App must be able to push, including force push, to the release branches and `develop` of the embargo repository.
- Turn off `forward-merge-release-lines.yml` in the embargo repository (or all its workflows, see opencrvs-core#14574). Otherwise every push to a release branch there opens a forward-merge pull request, such as opencrvs-embargo#60.

If the factory cannot read the security repository, or the embargo repository is missing a line branch, the factory logs an error at start and turns off only security mode.

##### Status on the Security project

In security mode, the factory updates the Status field of each security issue on the Security project (`FACTORY_HOTFIX_SECURITY_PROJECT`) when its card enters a stage (`issue-status.ts`, configured in `hotfix/project-status.ts`):

| When the card enters | The Status becomes |
| --- | --- |
| Planning or Building | In development |
| Waiting for disclosure | Waiting for disclosure |
| Disclose | Disclosed |
| Done | Waiting for release |

The factory checks every 2 minutes and only looks at moves since its last check. It only moves a Status forward, so it never undoes a later Status such as Released. People set the other statuses (Advisory drafted, Waiting for advisory, Released), because the factory does not know when a release goes out or when an advisory is published. Moves made before the worker started are not picked up: set those statuses by hand.

#### Before you turn the board on

- `forward-merge-release-lines.yml` in opencrvs-core must not run on `push`. Otherwise it opens a second pull request for each fix (decision D1 of the spec).
- The `hotfix:<line>` labels must exist in opencrvs-core.
- The project uses the intake order evaluator, so put the Hotfix board first in the intake order (Routing › Check earlier, then Save order). Otherwise an issue that has a hotfix label and also a label that another board takes, such as `AI Friendly`, lands on the other board.
- The GitHub App must be able to write contents and pull requests in the documentation repository.
- An admin adds these intake routes to the project (`POST /web/factory/projects/<project>/intake-routes`). Factory cannot match the start of a label, so the routes list each label. Keep the labels of lines that are no longer supported in the lists, so that Check rejects issues that still use them.

  ```json
  { "name": "Hotfix issues go to Check", "on": ["work_item.opened"],
    "when": { "operator": "AND", "conditions": [{ "field": "item.labels", "operator": "in", "value": ["hotfix:1.9.x", "hotfix:2.0.x", "hotfix:2.1.x"] }] },
    "target": { "boardKey": "hotfix", "phaseKey": "check" } }
  ```

  ```json
  { "name": "Issues labelled for a hotfix move to the hotfix board", "on": ["work_item.updated"],
    "when": { "operator": "AND", "conditions": [{ "field": "event.labels.added", "operator": "in", "value": ["hotfix:1.9.x", "hotfix:2.0.x", "hotfix:2.1.x"] }] },
    "target": { "boardKey": "work", "phaseKey": "check", "moveToBoardKey": "hotfix" } }
  ```

  ```json
  { "name": "Hotfix issues closed as not planned go to Canceled", "on": ["work_item.closed"],
    "when": { "operator": "AND", "conditions": [{ "field": "event.reason", "operator": "equals", "value": "canceled" }] },
    "target": { "boardKey": "hotfix", "phaseKey": "canceled" } }
  ```

  The third route also keeps a hotfix card in place when the merge into `develop` closes the issue. The merge rules then move it to Done. Test each route with `POST .../intake/test` before you rely on it.

### The Renovate board

The Renovate board is for the security pull requests of Renovate in opencrvs-core. The skill `opencrvs-renovate-prescreen` has the rules for the verdict, and `renovate/decide.ts` has the rules of the worker. Every 5 minutes the worker looks at the cards:

- **Intake**: when CI is complete, green or red, it adds the label `factory:start`, and a route moves the card to Prescreen.
- **Merge now**: when CI is green, it asks in Slack to approve and merge the pull request right away, once for each commit. It never merges. It runs red CI again one time. When CI is still red, the pull request has conflicts or a reviewer requested changes, it moves the card to Needs a person and posts in Slack.
- **Close**: it closes the pull request with a comment that has the reason of the agent.
- A new commit after the verdict sends the card back to Prescreen.

It posts in `SLACK_QUESTIONS_CHANNEL_ID`. Without Slack, nobody gets a message to merge. The GitHub App needs Actions: write to run CI again. Without it, red CI goes to Needs a person. With `renovate` (or `all`) in `FACTORY_INPUTS_OFF`, the worker changes nothing and logs what it would do (`[renovate-worker] DRY RUN`).

An admin adds these intake routes to the project (`POST /web/factory/projects/<project>/intake-routes`). Put the Renovate board before the Main board in the intake order. Otherwise the Main board takes the pull requests.

```json
{ "name": "Renovate security pull requests go to Intake", "on": ["pull_request.opened"],
  "when": { "operator": "AND", "conditions": [
    { "field": "source.kind", "operator": "equals", "value": "pull_request" },
    { "field": "source.repository", "operator": "equals", "value": "opencrvs/opencrvs-core" },
    { "field": "item.author", "operator": "equals", "value": "renovate[bot]" },
    { "field": "item.title", "operator": "contains", "value": "[security]" }] },
  "target": { "boardKey": "renovate", "phaseKey": "intake" } }
```

```json
{ "name": "Renovate pull requests with factory:start go to Prescreen", "on": ["pull_request.updated"],
  "when": { "operator": "AND", "conditions": [
    { "field": "event.labels.added", "operator": "in", "value": ["factory:start"] },
    { "field": "card.phase", "operator": "equals", "value": "intake" }] },
  "target": { "boardKey": "renovate", "phaseKey": "prescreen" } }
```

```json
{ "name": "Merged Renovate pull requests go to Done", "on": ["pull_request.merged"],
  "target": { "boardKey": "renovate", "phaseKey": "done" } }
```

```json
{ "name": "Closed Renovate pull requests go to Canceled", "on": ["pull_request.closed"],
  "target": { "boardKey": "renovate", "phaseKey": "canceled" } }
```

The first route reads the title and not the label `Security`, because Renovate adds the label after it opens the pull request. The routes do not bring in pull requests that were open before.

## About Mastra Factory

Mastra Factory is an open source environment for building software with coding agents. Connect your repository to turn issues into plans, implementations, and reviewed pull requests.

This template runs the Factory Server entirely on infrastructure you operate, with no Mastra platform services. Keep it separate from the repository you want agents to change.

Read the [documentation](https://factory.mastra.ai/) or [watch the Mastra Factory overview](https://youtu.be/iMA-Xkhj7fU).

## What it uses

`src/mastra/index.ts` wires each service explicitly:

| Service     | Provider                                   | Configured by                       |
| ----------- | ------------------------------------------ | ----------------------------------- |
| Storage     | PostgreSQL with pgvector                   | `DATABASE_URL`                      |
| Auth        | [WorkOS](https://workos.com)               | `WORKOS_*`                          |
| Source code | Your own GitHub App                        | `GITHUB_APP_*`                      |
| Sandboxes   | Local — agent commands run on this machine | —                                   |
| Secrets     | AES encryption of stored credentials       | `FACTORY_CREDENTIAL_ENCRYPTION_KEY` |

To change a service, replace its instance in `src/mastra/index.ts`. See [Configure your Factory](#configure-your-factory).

> [!WARNING]
> Local sandboxes run agent commands as the server's user, with access to its files and network. Use them only on a machine dedicated to this Factory. For shared or multi-tenant hosts, replace `LocalFactorySandbox` with an isolated provider such as `E2BFactorySandbox`.

## Start the Factory Server

1. Install dependencies with `npm install` (`npm create factory` already did this).
1. Copy `.env.example` to `.env` (`npm create factory` already did this).
1. Generate a credential encryption key and save it as `FACTORY_CREDENTIAL_ENCRYPTION_KEY`. Preserve it across restarts and deployments, and keep a protected backup.

   ```bash
   openssl rand -base64 32
   ```

1. Start the local PostgreSQL service and set `DATABASE_URL=postgres://factory:factory@localhost:54330/factory`:

   ```bash
   npm run db:up
   ```

1. Create a [WorkOS](https://dashboard.workos.com) application. Set `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, and a 32+ character `WORKOS_COOKIE_PASSWORD`. Add `http://localhost:4111/auth/callback` as a redirect URI.
1. [Create a GitHub App](https://factory.mastra.ai/configure/github) and fill in the `GITHUB_APP_*` variables.
1. Install Git and your repository's build tools on this machine, then start the server:

   ```bash
   npm run dev
   ```

Open the local URL printed by the server and sign in. The onboarding wizard asks you to select the repository agents should change and connect a model provider.

## Run your first issue

1. Open **Settings → Work Intake → GitHub issues**. Enable **Sync GitHub issues** and select your repository.
1. Create a small GitHub issue, such as adding contribution guidance to the repository's README.
1. Find the issue in **Work → Intake**, select **Investigate**, and open its session to follow the agent's work.

Continue with the [issue-to-pull-request walkthrough](https://factory.mastra.ai/#create-your-first-pull-request).

## Configure your Factory

| Configuration                                              | What you can change                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Models](https://factory.mastra.ai/configure/models)       | Provider access, personal or organization credentials, and default model. |
| [GitHub](https://factory.mastra.ai/configure/github)       | Repository access and personal issue intake.                              |
| [Linear](https://factory.mastra.ai/configure/linear)       | Add a `LinearIntegration` to `integrations`.                              |
| [Jira](https://factory.mastra.ai/configure/jira)           | Add a `JiraIntegration` to `integrations`.                                |
| [Slack](https://factory.mastra.ai/configure/slack)         | Add a `SlackIntegration` to `integrations`.                               |
| [Auth](https://factory.mastra.ai/configure/auth)           | Replace `MastraAuthWorkos` with another auth provider.                    |
| [Storage](https://factory.mastra.ai/configure/storage)     | Replace `PgFactoryStorage` with another Factory storage adapter.          |
| [Sandboxes](https://factory.mastra.ai/configure/sandboxes) | Replace `LocalFactorySandbox`, for example with `E2BFactorySandbox`.      |

## Deploy

Run Factory as a persistent Node.js service on a virtual machine or in a container. Set `MASTRACODE_PUBLIC_URL` to the public HTTPS origin, update your WorkOS and GitHub App callback URLs to match, and supply the `.env` values through the deployment environment. Then build and start the server:

```bash
npm run build
npm run start
```

See [self-hosting](https://factory.mastra.ai/deployment#self-host) for runtime requirements.

### OpenCRVS non-prod cluster

The OpenCRVS Factory runs at https://factory.opencrvs.dev in the non-prod Kubernetes cluster.

- `Dockerfile` builds the server image. The image also has the tools that agents use in the local sandboxes: git, the GitHub CLI, Node.js from `opencrvs-core/.nvmrc`, pnpm and native build tools.
- `.github/workflows/publish-image.yml` pushes the image to `ghcr.io/opencrvs/factory` on each push to `main`.
- `.github/workflows/test.yml` runs `npm run check` and `npm test` on each pull request to `main` and on each push to `main`. It starts PostgreSQL for the tests of the findings table.
- The Helm values, the network policy and the setup steps are in [`opencrvs-testland-infrastructure/environments/non-prod/factory`](https://github.com/opencrvs/opencrvs-testland-infrastructure/tree/develop/environments/non-prod/factory).

When you change the Node.js version in `opencrvs-core/.nvmrc`, change the `FROM` line in `Dockerfile` and `node-version` in `.github/workflows/test.yml` too.

`src/mastra/index.ts` reads these settings:

| Variable | Default | What it does |
| -------- | ------- | ------------ |
| `MASTRACODE_DISPATCH_MAX_IN_FLIGHT` | `2` | Automated agent runs at the same time. Minimum 1. |
| `MASTRACODE_DISPATCH_MAX_INTERACTIVE_IN_FLIGHT` | `1` | Extra slots for replies from people in GitHub. |
| `FACTORY_SESSION_MAX_IDLE_DAYS` | `7` | At start, delete the session folders that had no change for this many days. `0` turns it off. |
| `FACTORY_ISSUE_PROJECT` | — | The GitHub project that tracks the issues, such as `opencrvs/4`. The factory updates the Status of an issue there as its card moves. See [The Main board](#the-main-board). |
| `FACTORY_INPUT_MAX_ACTIVE` | `1` | How many cards of one automated check can be in progress at the same time. See [The Automations board](#the-automations-board). |
| `FACTORY_INPUTS_OFF` | — | The automated checks to turn off, such as `flaky-e2e`, or `all`. Their cards stay in Intake. `renovate` puts the worker of the Renovate board in dry run. |
| `FACTORY_HOTFIX_LINES` | — | The supported release lines of the hotfix board, oldest first, such as `2.0.x,2.1.x`. Without it, there is no hotfix board. See [The Hotfix board](#the-hotfix-board). |
| `FACTORY_HOTFIX_REPOSITORY` | `opencrvs/opencrvs-core` | The repository of the release lines. |
| `FACTORY_HOTFIX_FINAL_TARGET` | `develop` | The branch that gets every fix last. |
| `FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY` | `opencrvs/documentation` | The repository of the release notes. |
| `FACTORY_HOTFIX_SECURITY_LABEL` | `security` | The label of a security issue, compared without case. |
| `FACTORY_HOTFIX_SECURITY` | on | `off` turns the security mode off. See [The security mode](#security-mode). |
| `FACTORY_HOTFIX_SECURITY_REPOSITORY` | `opencrvs/security` | The private repository of the security issues. |
| `FACTORY_HOTFIX_EMBARGO_REPOSITORY` | `opencrvs/opencrvs-embargo` | The private copy of the repository of the release lines. |
| `FACTORY_HOTFIX_PATCH_REPOSITORIES` | `opencrvs/opencrvs-countryconfig,opencrvs/opencrvs-farajaland` | Public repositories with no private copy. An empty value means none. |
| `FACTORY_HOTFIX_SECURITY_PROJECT` | `opencrvs/17` | The organization project of the security issues. A worker sets their Status as their cards move. `off` turns it off. See [The Status on the Security project](#status-on-the-security-project). |

## Change the factory

Make every change in the code of this repository, not in the Factory UI. The server writes the boards from the code every time it starts.

### Where things are

| To change | Edit |
| --- | --- |
| The stages of a board, the moves between them, or the instructions for a stage | The board file in `src/mastra/boards/`. |
| What the agent does in a stage | The skill for that stage: `src/mastra/factory-skills/<skill>/SKILL.md`. |
| A tool that the agents use | `release/tools.ts`, `hotfix/tools.ts`, `e2e-pods/` or `findings/`. |
| How a card moves when a pull request is opened, merged or closed | `release/rules.ts`, `hotfix/rules.ts` or `trivy/rules.ts`. They are combined in `src/mastra/index.ts`. |
| A background worker, an automated check or an integration | Its own folder or file. Register it in `src/mastra/index.ts`. |
| An environment variable | `src/mastra/index.ts`, and the tables in this README. |
| Which board an issue goes to | The intake routes of the project, in the Factory UI or through the API. They are not in the code. |

### Rules

- Before any Mastra work, read the docs of the installed version: `node_modules/@mastra/core/dist/docs/SKILL.md` and `node_modules/@mastra/factory/README.md`. The APIs change between versions.
- Register all agents, tools, workflows, integrations and scorers in `src/mastra/index.ts`.
- Do not rename stage keys. Cards, intake routes, rules and workers refer to them. Factory's own skills and workers look for the stages `planning`, `execute` and `pr-review` by these keys.
- Factory refuses a board that removes a stage while a card is still in it. The project then keeps its old board, and the server logs an error. Move the cards out of the stage first.
- The `runner.instructions` of a stage can be at most 1,000 characters. Put longer text in the skill.
- Factory finds the pull request loop of a board by looking at its stages: the review stage uses the `review` context and grants `factory_review_source`. On the Hotfix board, no stage after Building may list `pr-review` as a next stage, or Factory treats it as the build stage.
- If someone edits a skill in Settings › Skills, that edit wins over the code. After you change a skill, check `GET /web/factory/skills?projectId=<project id>` to make sure no edit in the project hides your change.
- On GitHub, the Factory GitHub App shows as the author `opencrvs-factory[bot]`. Factory does not trust it as an author, so a rule for its issues must check `item.author`, not `item.trusted`.
- Write everything people read (README, skills, instructions, commit messages) in plain, simple English: short sentences, active voice, common words.

### Test the change

Each board has a test file next to it (`boards/*.test.ts`). The tests run `compileStoredBoard()` and `codeBehaviourConflicts()` from `@mastra/factory/boards/stored-board`, which are the same checks that `upsertBoard()` runs. When you add a rule to a board, add a test for it.

```bash
npm run check
```

```bash
npm test
```

The findings table tests need PostgreSQL. Without it, they are skipped:

```bash
npm run db:up
```

```bash
FINDINGS_TEST_DATABASE_URL=postgres://factory:factory@localhost:54330/factory npm test
```

To try your change, run `npm run dev` and open http://localhost:4111. You must sign in with WorkOS, or the API answers 401.

### Ship the change

1. Push to `main`. Do not open pull requests in this repository. `test.yml` runs the checks and tests on every push.
2. `publish-image.yml` builds the image and pushes it as `ghcr.io/opencrvs/factory:<short sha>` and `latest`. A newer push cancels the build of an older one. To see which commit `latest` contains, read its label `org.opencontainers.image.revision`.
3. A push does not deploy. The deployment runs `latest` and always pulls it again, so restarting the deployment deploys the new image:

   ```bash
   kubectl -n factory rollout restart deployment/factory
   ```

   A restart stops every agent run that is in progress. Before you restart, look in the table `factory_open_runs` for runs with a recent heartbeat. Wait for them to finish, or tell their owners. After the restart, Factory tries to start the stopped runs again. Check that they run, and retry a run that failed.

   The deployment must use the strategy `Recreate`, so that the old pod stops before the new one starts. Factory expects one server: with a rolling update, both pods resume the same runs for about a minute. The opencrvs-addon chart has no value for the strategy, so the strategy is set with a patch, and `helm upgrade` keeps it:

   ```bash
   kubectl -n factory patch deployment factory --type merge -p '{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}'
   ```

   Each session thread has a lock file in `/data/home/.local/share/mastracode/locks`, with the PID of the server that holds it. The server does not remove its locks when it stops, and in a new pod another process can have the same PID. So `docker-entrypoint.sh` deletes all the lock files before the server starts. Without that, the stopped runs fail with "Thread ... is locked by another process".
4. When the server starts, it writes the boards. Check the log for `[boards] Factory refused the board`.

## Scripts

| Script                              | What it does                                         |
| ----------------------------------- | ---------------------------------------------------- |
| `npm run dev`                       | Start the local Factory Server with its UI and API.  |
| `npm run build`                     | Build the server and Factory UI in `.mastra/output`. |
| `npm run start`                     | Run the production build.                            |
| `npm run db:up` / `npm run db:down` | Start or stop the local PostgreSQL service.          |

## Troubleshooting

- **Runtime:** Use a Node.js version that matches `engines.node` in this project's `package.json`.
- **Port changes:** Set `PORT` and update `MASTRACODE_PUBLIC_URL` to match. Update your WorkOS and GitHub App callback URLs.
- **Missing issues:** Check repository access and your **Work Intake** selections. See [intake troubleshooting](https://factory.mastra.ai/troubleshooting#intake-is-empty).

See [Troubleshooting](https://factory.mastra.ai/troubleshooting) or [Environment variables](https://factory.mastra.ai/reference/configuration).

## License

Apache-2.0
