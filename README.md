# Mastra Factory (self-hosted)

## The boards

The factory has four boards. The code in `src/mastra/boards/` defines them, and each start of the server writes them into every project with `factory.upsertBoard()`. So a change to a board in the Factory UI is lost at the next start: change the board in the code. See [Change the factory](#change-the-factory).

| Board | Key | Code | Takes |
| --- | --- | --- | --- |
| [Main](#the-main-board) | `work` | `boards/main.ts` | The issues of people. |
| [Automations](#the-automations-board) | `automations` | `boards/automations.ts` | The issues that the automated inputs file, such as flaky E2E tests, and the Trivy issues of opencrvs/security. |
| [Release](#the-release-board) | `release` | `boards/release.ts`, `release/` | The issues "Release X.Y.Z" of opencrvs-core, with the label `release`. |
| [Hotfix](#the-hotfix-board) | `hotfix` | `boards/hotfix.ts`, `hotfix/` | The issues with a label `hotfix:<line>`, in opencrvs-core and in opencrvs/security. Only with `FACTORY_HOTFIX_LINES`. |

```mermaid
flowchart LR
  person[Issue of a person] --> main[Main board]
  input[Automated input, such as flaky-e2e] -->|fileFinding| bot[Issue of opencrvs-factory bot] --> automations[Automations board]
  trivy[Issue of opencrvs/security with the label trivy] --> automations
  releaseIssue[Issue Release X.Y.Z with the label release] --> release[Release board]
  hotfixIssue[Issue with a label hotfix:line] --> hotfix[Hotfix board]
  securityIssue[Issue of opencrvs/security with a label hotfix:line] --> hotfix
```

The intake routes send each issue to its board. They are project data, not code: set them in the Factory UI (Settings › Work Intake) or with `POST /web/factory/projects/<project>/intake-routes`, and check each one with `POST .../intake/test`.

In the diagrams below:

- A rectangle is a working stage: an agent does the work.
- A rounded box is a resting stage: the card waits for a person or for GitHub.
- A thick arrow is a move that only a person makes.

On every board, people review and merge every pull request. The factory never merges a pull request. A person can move a card to any stage that its stage allows, at any time.

### The Main board

The Main board takes the issues of people. It is Factory's Work board with no Triage. No stage starts on its own, and a person approves every plan.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person starts the work| planning[Planning]
  planning ==>|a person approves the plan| execute[Building]
  execute -->|the agent opens the pull request| review[Review]
  review -->|changes requested| execute
  review ==>|a person merges the pull request| done([Done])
  intake & planning & execute & review -.-> canceled([Canceled])
```

1. **Intake**: a new issue waits here. A person starts the work.
2. **Planning**: the agent writes a plan. A person approves it, or asks for changes.
3. **Building**: the agent makes the change and opens the pull request. It asks the person who approved the work to review it (`approver-review.ts`).
4. **Review**: the agent reviews the pull request. When it requests changes, the card goes back to Building.
5. **Done**: a person merged the pull request.

Building and Review have one instruction of our own (`MAIN_INSTRUCTIONS`): write and check each `CHANGELOG.md` entry of opencrvs-core with the skill `opencrvs-changelog`.

With `FACTORY_ISSUE_PROJECT` (for example `opencrvs/4`), a worker (`issue-status.ts`) sets the Status of the issue on that project: In Development when the card enters Building, In Code Review when the pull request is ready for review, and Ready for release when it merges.

### The Automations board

The Automations board takes the issues that the automated inputs file. An input finds problems and files each one with the tool `fileFinding` (`findings/`), as the GitHub App `opencrvs-factory[bot]`. It uses no model. The only input now is flaky-e2e (`flaky-e2e/`), which runs once a day.

Each working stage starts on its own, and Planning approves its own plan. So a card goes from Triage to an open pull request with no approval from a person. A person merges the pull request.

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

1. **Intake**: the card waits for the input gate (`input-gate.ts`). The gate starts the oldest cards of an input while that input has fewer than `FACTORY_INPUT_MAX_ACTIVE` (default 1) active cards. A card is active in a working stage, and in any stage while it has an open pull request. To start a card, the gate adds the label `factory:start`, and an intake route moves the card to Triage. `FACTORY_INPUTS_OFF` keeps the cards of an input (or `all`) in Intake.
2. **Triage** (`opencrvs-triage`): the agent checks the issue. It can close it as already fixed, or as a duplicate.
3. **Root cause** (`opencrvs-root-cause`): the agent reproduces the problem with a failing test, and finds the cause.
4. **Planning**: the agent writes the plan, approves it, and posts it as a comment on the issue.
5. **Building**: the agent makes the fix and opens the pull request. It writes the description with `opencrvs-pr-description`.
6. **Review**: the agent reviews the pull request with `opencrvs-review-checklist`. From the second review that requests changes, the card goes to Needs a person, not back to Building.
7. **Needs a person**: an agent could not go on. A person decides what happens next.

Each stage follows a learning rule: when a missing or wrong fact cost time, the agent writes it in the most specific context file (`AGENTS.md`, `CONTEXT.md`, `docs/coding-standards/`, `docs/adr/` or `.claude/skills/`), in the same pull request.

The issues of the inputs have no `source:` or `kind:` labels. The intake routes find them by their author, the input gate reads their input from the findings table, and the agents read their kind in the section `## Source` of the body.

#### The Trivy issues

The workflow `trivy-scan.yml` in `opencrvs/security` scans opencrvs-core and its images, and files one issue for each fix, with the label `trivy`. These issues are an input with the name `trivy`, but fileFinding does not file them. So the factory knows them by their repository and their label (`trivy/issues.ts`), and not by their author.

- The input gate starts them as the cards of every other input. `FACTORY_INPUTS_OFF=trivy` keeps them in Intake.
- The skill `opencrvs-trivy` has their rules for each stage. The issue is private and the pull request in opencrvs-core is public, so the pull request gives only facts that are public already.
- Triage sends a card to **Needs a person** when a person without a login can reach the vulnerability, before anything is public. It leaves a card in Intake when Renovate has a pull request for the same update.
- `trivy/rules.ts` attaches the pull request in opencrvs-core to the card. Without it, the pull request gets a card of its own on the Main board, because the issue is in another repository.

An admin adds these intake routes to the project (`POST /web/factory/projects/<project>/intake-routes`). Without them, no Trivy issue reaches the board. Check each route with `POST .../intake/test`.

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

The Release board runs the patch and minor releases of opencrvs-core, together with the release of opencrvs/infrastructure. A person opens an issue "Release X.Y.Z" with the label `release`. The tickets of the release are the issues of the milestone X.Y.Z. They stay on their own boards.

All agent stages use one session (the context `release`), so Release knows what Prepare found.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person| prepare[Prepare]
  prepare -->|ready| releasePr[Release pull request]
  prepare -->|blocked| needsPerson([Needs a person])
  releasePr -->|opened| waitingForReview([Waiting for review])
  waitingForReview -->|people merge the release pull request| waitingForGo([Waiting for go])
  waitingForReview -->|closed with no merge| needsPerson
  waitingForGo ==>|a person gives the go| release[Release]
  release -->|released| verify[Verify]
  release -->|stopped| needsPerson
  verify -->|verified| followUp([Follow-up])
  verify -->|failed| needsPerson
  followUp ==>|a person| done([Done])
  needsPerson ==>|a person fixes the cause| prepare
```

1. **Prepare** (`opencrvs-release-prepare`): the agent checks the release and changes nothing:
   - the version and the branch `release/X.Y.x`,
   - the version files that `init-release.yml` bumps: `version` and `appVersion` of each `charts/*/Chart.yaml`, the image tags in the `values.yaml` of the charts, and the defaults of the countryconfig-template Tiltfile (`release/scope.ts`),
   - the Status of each ticket on the IET (opencrvs/14) and Core (opencrvs/4) projects. A ticket is done when its Status is Completed on both,
   - the changelog section, CI and the toolkit,
   - the release of opencrvs/infrastructure: its branch, its `package.json`, its version files (`release/infrastructure-versions.ts`), its changelog section and its draft release.

   A missing changelog entry does not block Prepare.
2. **Release pull request** (`opencrvs-release-pull-request`): the agent writes an entry for each done ticket that has none, and commits it on `release-pr/X.Y.Z` from the head of `release/X.Y.x` with the tool `release_pull_request`. It never writes a Security entry, and never changes an entry of people. With no missing entry, the commit is empty: there is always a pull request in which people review the changelog and the changes of the release. The agent opens the pull request with `gh pr create`, so that Factory links it to the card.
3. **Waiting for review**: people review and merge the release pull request. `release/rules.ts` attaches the pull request to the card, and moves the card to Waiting for go when it merges.
4. **Waiting for go**: only a person moves the card to Release. That move is the go.
5. **Release** (`opencrvs-release`): see the diagram below. The toolkit publish and the tags stop when the branch changed after the merge of the release pull request (except for the pin commit of the toolkit), when a version file does not have the version, or when the release of infrastructure is not ready.
6. **Verify** (`opencrvs-release-verify`): the agent checks the workflows of the tag, the images, the npm packages, the release notes and the release of infrastructure, and drafts the announcement. It changes nothing.
7. **Follow-up**: people merge the release notes pull request, publish the security advisories, post the announcement and close the release issue.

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
  Agent->>Infra: tags vX.Y.Z on the head of its release branch
  Agent->>Core: tags vX.Y.Z on the head of release/X.Y.x
  Note over Agent,Core: publishes the draft releases of both, core with its changelog section
  Agent->>Core: closes each done ticket and the milestone
  Agent->>Docs: opens the release notes pull request
```

The tag of infrastructure comes first, because `init-release.yml` of core moves the branch of infrastructure to the next patch when the release of core is published, and create-countryconfig uses vX.Y.Z only when the tag exists in both repositories. A ticket that is not done stays open, and then the milestone stays open too.

The tools are in `release/`. They refuse a call that changes something from a session that does not work a release card in the right stage. The factory writes only the branches `release-pr/...` in opencrvs-core. To start the workflow, the GitHub App needs Actions: write. Without it, the tool tells the agent to ask a person to start the workflow by hand.

### The Hotfix board

The Hotfix board runs the hotfix process for opencrvs-core. `FACTORY_HOTFIX_LINES` turns it on. `index.ts` writes it only when the lines and their branches pass the check at start.

```mermaid
flowchart LR
  intake([Intake]) --> check[Check]
  check -->|wrong version label| canceled([Canceled])
  check -->|correct| planning[Planning, approves its own plan]
  planning --> execute[Building]
  execute -->|original pull request| review[Review]
  review -->|changes requested| execute
  review ==>|a person merges the original pull request| forwardMerge[Forward merge]
  forwardMerge -->|forward-merge pull requests open| merging([Waiting for merges])
  merging -->|every pull request is merged| done([Done])
  merging -->|a pull request is closed with no merge| needsPerson([Needs a person])
```

```mermaid
flowchart LR
  fix[hotfix/14194-20x] -->|original pull request| line20[release/2.0.x]
  line20 -.->|cherry-pick -x| into21[hotfix/14194-into-21x]
  line20 -.->|cherry-pick -x| intoDevelop[hotfix/14194-into-develop]
  into21 -->|forward-merge pull request| line21[release/2.1.x]
  intoDevelop -->|forward-merge pull request| develop[develop]
```

1. A hotfix issue has one label `hotfix:<line>` for the oldest supported line that needs the fix, for example `hotfix:2.0.x`. An intake route sends it to **Check**.
2. **Check** rejects an issue with no version, more than one version or a version that is not supported. It writes the reason on the issue and moves the card to **Canceled**. A correct issue goes to **Planning**. Planning approves its own plan, and Building starts on its own.
3. **Building** opens the original pull request from `hotfix/<issue>-<line without dots>` (for example `hotfix/14194-20x`) into `release/<line>`, with an entry in `CHANGELOG.md`. **Review** reviews it.

   The factory makes each hotfix branch as a linked branch of the issue before it pushes (`hotfix_prepare_branch`). GitHub links a pull request into a release line to the issue only this way: it reads `Fixes #<issue>` only for pull requests into the default branch, and it has no API to link a pull request by hand. GitHub cannot link a branch that exists already. Linked branches are a public preview feature of GitHub.
4. When a person merges it, the card goes to **Forward merge**. The factory cherry-picks the original commit with `git cherry-pick -x` to each newer supported line and to `develop`, resolves the conflicts, and opens one pull request for each (`hotfix/<issue>-into-21x`, `hotfix/<issue>-into-develop`).
5. The card waits in **Waiting for merges**. It goes to **Done** when every pull request is merged, the one into `develop` too. A pull request that a person closes without a merge sends the card to **Needs a person**.
6. To release a line, add a card with **New card** on the hotfix board, name it `Release <line>` (for example `Release 2.0.x`), and move it to **Release**. The factory checks the version, the tag, the draft release and `CHANGELOG.md`, makes the tag `v<version>`, publishes the draft release with the notes of `CHANGELOG.md`, and opens a pull request with the release notes in the documentation repository. `init-release.yml` then starts the next patch, and GitHub CI builds the packages and images.

```mermaid
flowchart LR
  intake([Intake]) ==>|a person adds Release line| release[Release]
  release -->|released| done([Done])
  release -->|stopped| needsPerson([Needs a person])
```

`hotfix/rules.ts` replaces Factory's merged and closed pull request rules for the cards of this board only. It reads the pull requests on GitHub by their branch names. These rules run only for a pull request that Factory links to the card. Factory records the link of a pull request in another repository only when the output of the command that ran `gh pr create` has exactly one pull request URL, so the skills tell the agent to open each pull request with a command of its own. `hotfix/sweep.ts` is the backstop: every 10 minutes it reads the pull requests of each card in Waiting for merges and queues the move that the rules would make.

`hotfix/tools.ts` gives the agents the tools `hotfix_check_issue`, `hotfix_prepare_branch`, `hotfix_status`, `hotfix_skip_target`, `hotfix_release` and `hotfix_release_notes`, and in the security mode also `hotfix_save_patch` and `hotfix_disclose`. The tools that change something work only from the session of the right card in the right stage.

#### The security mode

A hotfix issue in `opencrvs/security` is a vulnerability that is not public yet. The board takes it as a security card. Nothing of the fix becomes public until a person moves the card to **Disclose**, just before the release.

```mermaid
flowchart LR
  check[Check] --> planning[Planning]
  planning --> execute[Building, in opencrvs-embargo]
  execute --> review[Review]
  review ==>|a person merges the original pull request| forwardMerge[Forward merge, in opencrvs-embargo]
  forwardMerge --> merging([Waiting for merges])
  merging -->|last embargo pull request merged| disclosureWait([Waiting for disclosure])
  disclosureWait ==>|a person, when people are ready to release| disclose[Disclose]
  disclose -->|public pull requests open| merging
  merging -->|last public pull request merged| done([Done])
  execute & forwardMerge -->|sync has conflicts| needsPerson([Needs a person])
  needsPerson -->|a person merges the sync pull request| execute
```

1. The issue has a label `hotfix:<line>`, as in opencrvs-core. The intake route sends it to **Check**.
2. **Planning** gives the work of each target: the line, each newer line and `develop`. Planning approves its own plan.
3. **Building** opens the original pull request in `opencrvs/opencrvs-embargo`, into `release/<line>`. The release branches and `develop` of the embargo repository are copies of the same branches in opencrvs-core, with no pull requests to keep them up to date. Before the factory makes a branch, it replaces the embargo branch with the public one when the embargo branch does not have its head: a forced push with a lease, so GitHub refuses it when the branch moved since the check. While the embargo branch has a fix of the factory whose public pull request is not merged yet, a replacement would remove that fix. Then the factory merges the public branch into the embargo branch instead, and pushes the merge commit without force. The merge commit never becomes public: the disclosure takes only the changes of the merged embargo pull requests.

   When that merge has conflicts, the agent resolves them, pushes the merge to `sync/<issue>-<base without dots>-<core head>` and opens a sync pull request into the embargo branch, and the card goes to **Needs a person**. While a sync pull request into a branch is open, the factory makes no branch from it. A person must merge it with a merge commit: after a squash or a rebase, the embargo branch does not have the head of the public one. The merge moves the card back to Building or Forward merge (`hotfix/rules.ts`). The sweep does not make this move.

   The pull request is private, so its title and description can describe the vulnerability and give the proof. The `CHANGELOG.md` entry and the code comments cannot, because the diff becomes public at the disclosure. The commit messages stay neutral too, as a second safety.

   A change to a public repository that has no private copy (`FACTORY_HOTFIX_PATCH_REPOSITORIES`) stays on the security issue as a patch (`hotfix_save_patch`).
4. Factory attaches a pull request to a card only when the pull request is in the repository of the issue. So the rule `pullRequestOpened` in `hotfix/rules.ts` attaches each pull request of a security card (embargo and public) to the card. Then the security card goes to **Review** as a public card does. **Forward merge** works as for a public hotfix, but in the embargo repository. It also does the extra work that the plan gives a target, for example a codemod on `develop`.
5. When people merged every pull request in the embargo repository, the card goes to **Waiting for disclosure**.
6. When people are ready to release, a person moves the card to **Disclose**. The factory records the disclosure on the security issue and opens the public pull requests: in opencrvs-core from `security/<issue>-<base without dots>` (for example `security/137-20x`), with the changes of the merged embargo pull requests, and in the patch repositories from the saved patches. Each public pull request has one commit with a neutral message, for example "Security fix for 2.0.x", and the author of the fix (`neutralCommitCommand()` in `hotfix/tools.ts`). So no title, commit message, branch name or pull request number of the embargo repository goes public. The public pull requests do not describe the vulnerability.
7. The card waits in **Waiting for merges**, and goes to **Done** when people merged every public pull request. Then release the lines, and publish the security advisory. The factory never publishes an advisory.

Before you use the security mode:

- Link `opencrvs/opencrvs-embargo` to the Factory project, with the sandbox environment on. Otherwise Factory does not send the events of the embargo pull requests to the card. Link the patch repositories too, so that the board sees the merges of their public pull requests. Otherwise move the card to Done yourself.
- Make the labels `hotfix:<line>` in `opencrvs/security`.
- The GitHub App must be able to push, also with force, to the release branches and `develop` of the embargo repository.
- Turn off `forward-merge-release-lines.yml` in the embargo repository (or all its workflows, see opencrvs-core#14574). Otherwise each push to a release branch there opens a forward-merge pull request such as opencrvs-embargo#60.

When the factory cannot read the security repository, or the embargo repository does not have a line branch, it logs an error at start and turns only the security mode off.

##### The Status on the Security project

In the security mode, a worker (`issue-status.ts`, configured in `hotfix/project-status.ts`) sets the Status field of a security issue on the Security project (`FACTORY_HOTFIX_SECURITY_PROJECT`) when its card enters a stage:

| The card enters | Status |
| --- | --- |
| Planning or Building | In development |
| Waiting for disclosure | Waiting for disclosure |
| Disclose | Disclosed |
| Done | Waiting for release |

The worker looks every 2 minutes, and acts only on the moves since its last look. It moves an issue only forward in the order of the options, so it does not change a status that comes later, such as Released. People set the other statuses (Advisory drafted, Waiting for advisory, Released): the factory does not know when a release goes out or when an advisory is published. A move before the worker started does not change the status: set the status of such an issue by hand.

#### Before you turn the board on

- `forward-merge-release-lines.yml` in opencrvs-core must not run on `push`. Otherwise it opens a second pull request for each fix (decision D1 of the spec).
- The labels `hotfix:<line>` must exist in opencrvs-core.
- The project uses the intake order evaluator, so put the Hotfix board first in the intake order (Routing › Check earlier, then Save order). Otherwise an issue with a hotfix label and a label that an earlier board takes, such as `AI Friendly`, lands on that board.
- The GitHub App must be able to write the contents and pull requests of the documentation repository.
- An admin adds these intake routes to the project (`POST /web/factory/projects/<project>/intake-routes`). Factory cannot test a label prefix, so the routes name each label. Keep the label of a line that is no longer supported in the lists, so that Check rejects the issues that still use it.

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

  The third route also keeps a hotfix card where it is when the merge into `develop` closes the issue: the merge rules move it to Done. Check each route with `POST .../intake/test` before you rely on it.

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
| `FACTORY_ISSUE_PROJECT` | — | The organization project of the issues, such as `opencrvs/4`. A worker sets the Status of an issue as its card moves. See [The Main board](#the-main-board). |
| `FACTORY_INPUT_MAX_ACTIVE` | `1` | The most active cards of one automated input at the same time. See [The Automations board](#the-automations-board). |
| `FACTORY_INPUTS_OFF` | — | The automated inputs that are off, such as `flaky-e2e`, or `all`. Their cards stay in Intake. |
| `FACTORY_HOTFIX_LINES` | — | The supported release lines of the hotfix board, oldest first, such as `2.0.x,2.1.x`. Without it, there is no hotfix board. See [The Hotfix board](#the-hotfix-board). |
| `FACTORY_HOTFIX_REPOSITORY` | `opencrvs/opencrvs-core` | The repository of the release lines. |
| `FACTORY_HOTFIX_FINAL_TARGET` | `develop` | The branch that gets every fix last. |
| `FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY` | `opencrvs/documentation` | The repository of the release notes. |
| `FACTORY_HOTFIX_SECURITY_LABEL` | `security` | The label of a security issue, compared without case. |
| `FACTORY_HOTFIX_SECURITY` | on | `off` turns the security mode off. See [The security mode](#the-security-mode). |
| `FACTORY_HOTFIX_SECURITY_REPOSITORY` | `opencrvs/security` | The private repository of the security issues. |
| `FACTORY_HOTFIX_EMBARGO_REPOSITORY` | `opencrvs/opencrvs-embargo` | The private copy of the repository of the release lines. |
| `FACTORY_HOTFIX_PATCH_REPOSITORIES` | `opencrvs/opencrvs-countryconfig,opencrvs/opencrvs-farajaland` | Public repositories with no private copy. An empty value means none. |
| `FACTORY_HOTFIX_SECURITY_PROJECT` | `opencrvs/17` | The organization project of the security issues. A worker sets their Status as their cards move. `off` turns it off. See [The Status on the Security project](#the-status-on-the-security-project). |

## Change the factory

Change the factory in the code of this repository, not in the Factory UI. Each start writes the boards from the code again.

### Where things are

| You want to change | Change |
| --- | --- |
| A stage, a move, an outcome or the instructions of a stage | The board in `src/mastra/boards/`. |
| What an agent does in a stage | The skill of the stage in `src/mastra/factory-skills/<skill>/SKILL.md`. |
| A tool of the agents | `release/tools.ts`, `hotfix/tools.ts`, `e2e-pods/` or `findings/`. |
| How a pull request event moves a card | `release/rules.ts` or `hotfix/rules.ts`, combined in `src/mastra/index.ts`. |
| A worker, an input or an integration | Its folder or file, registered in `src/mastra/index.ts`. |
| An environment variable | `src/mastra/index.ts` and the tables of this README. |
| Where an issue goes | The intake routes of the project, in the Factory UI or with the API. They are not code. |

### Rules

- Read the Mastra docs of the installed version before any Mastra work: `node_modules/@mastra/core/dist/docs/SKILL.md` and `node_modules/@mastra/factory/README.md`. The APIs change between versions.
- Register all agents, tools, workflows, integrations and scorers in `src/mastra/index.ts`.
- Keep the keys of the stages. A card, an intake route, a rule or a worker can use them. Factory's skills and workers find the stages `planning`, `execute` and `pr-review` by their keys.
- Factory refuses a board that removes a stage while a card is in it. Then each project keeps its stored board, and the server logs the error. Move the cards out of the stage first.
- The `runner.instructions` of a stage can have at most 1,000 characters. Put the longer text in the skill.
- Factory finds the pull request loop of a board by its stages: the review stage is in the `review` context and grants `factory_review_source`. On the Hotfix board, no stage after Building may list `pr-review` in its moves, or Factory takes it as the build stage.
- A skill that a person edits in Settings › Skills takes precedence over the code. After you change a skill, read `GET /web/factory/skills?projectId=<project id>` to make sure that no project edit hides your change.
- On GitHub, the Factory GitHub App is the author `opencrvs-factory[bot]`. Factory does not trust it as an author, so a rule for its issues tests `item.author`, not `item.trusted`.
- Write the text that people read (README, skills, instructions, commit messages) in Simplified Technical English: short sentences, active voice, common words.

### Test the change

Each board has a test next to it (`boards/*.test.ts`). The tests run `compileStoredBoard()` and `codeBehaviourConflicts()` from `@mastra/factory/boards/stored-board`, the same checks as `upsertBoard()`. Add a test for each new rule of a board.

```bash
npm run check
```

```bash
npm test
```

The tests of the findings table need PostgreSQL. Without it, they skip:

```bash
npm run db:up
```

```bash
FINDINGS_TEST_DATABASE_URL=postgres://factory:factory@localhost:54330/factory npm test
```

To try the change, run `npm run dev` and open http://localhost:4111. The API answers 401 without a WorkOS sign-in.

### Ship the change

1. Push to `main`. Do not open a pull request in this repository. `test.yml` runs the checks and the tests on each push.
2. `publish-image.yml` builds the image and pushes `ghcr.io/opencrvs/factory:<short sha>` and `latest`. A newer push cancels the run of an older one, so read the label `org.opencontainers.image.revision` of `latest` to know which commit it has.
3. The push does not deploy. The deployment runs `latest` with the pull policy Always, so a restart deploys it:

   ```bash
   kubectl -n factory rollout restart deployment/factory
   ```

   A restart stops each agent run that is in flight, and Factory does not start it again. Before the restart, find the runs with a recent heartbeat in the table `factory_open_runs`, and wait for them or tell their owners. After the restart, start the stopped runs again.
4. At start, the server writes the boards. Read the log for `[boards] Factory refused the board`.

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
