# Mastra Factory (self-hosted)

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
| `FACTORY_HOTFIX_LINES` | — | The supported release lines of the hotfix board, oldest first, such as `2.0.x,2.1.x`. Without it, there is no hotfix board. See [The hotfix board](#the-hotfix-board). |
| `FACTORY_HOTFIX_REPOSITORY` | `opencrvs/opencrvs-core` | The repository of the release lines. |
| `FACTORY_HOTFIX_FINAL_TARGET` | `develop` | The branch that gets every fix last. |
| `FACTORY_HOTFIX_DOCUMENTATION_REPOSITORY` | `opencrvs/documentation` | The repository of the release notes. |
| `FACTORY_HOTFIX_SECURITY_LABEL` | `security` | The label of a security issue, compared without case. |

### The hotfix board

The hotfix board runs the hotfix process for opencrvs-core. People review and merge every pull request. The factory never merges a pull request.

1. A hotfix issue has one label `hotfix:<line>` for the oldest supported line that needs the fix, for example `hotfix:2.0.x`. An intake route sends it to **Check**.
2. **Check** rejects an issue with no version, more than one version or a version that is not supported. It writes the reason on the issue and moves the card to **Canceled**. A correct issue goes to **Planning**. A person approves the plan.
3. **Building** opens the original pull request from `hotfix/<issue>-<line without dots>` (for example `hotfix/14194-20x`) into `release/<line>`, with an entry in `CHANGELOG.md`. **Review** reviews it.

   The factory makes each hotfix branch as a linked branch of the issue before it pushes (`hotfix_prepare_branch`). GitHub links a pull request into a release line to the issue only this way: it reads `Fixes #<issue>` only for pull requests into the default branch, and it has no API to link a pull request by hand. GitHub cannot link a branch that exists already. Linked branches are a public preview feature of GitHub.
4. When a person merges it, the card goes to **Forward merge**. The factory cherry-picks the original commit with `git cherry-pick -x` to each newer supported line and to `develop`, resolves the conflicts, and opens one pull request for each (`hotfix/<issue>-into-21x`, `hotfix/<issue>-into-develop`).
5. The card waits in **Waiting for merges**. It goes to **Done** when every pull request is merged, the one into `develop` too. A pull request that a person closes without a merge sends the card to **Needs a person**.
6. To release a line, add a card with **New card** on the hotfix board, name it `Release <line>` (for example `Release 2.0.x`), and move it to **Release**. The factory checks the version, the tag, the draft release and `CHANGELOG.md`, makes the tag `v<version>`, publishes the draft release with the notes of `CHANGELOG.md`, and opens a pull request with the release notes in the documentation repository. `init-release.yml` then starts the next patch, and GitHub CI builds the packages and images.

`hotfix/rules.ts` moves the cards when the pull requests merge or close. It reads the pull requests on GitHub by their branch names. `hotfix/tools.ts` gives the agents the tools `hotfix_check_issue`, `hotfix_status`, `hotfix_skip_target`, `hotfix_release` and `hotfix_release_notes`. The tools that change something work only from the session of the right card in the right stage.

Before you turn the board on:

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
