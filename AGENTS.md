# AGENTS.md

## CRITICAL: Read the Mastra docs of the installed version first

Read the docs BEFORE any Mastra work. Never rely on cached knowledge — APIs change between versions. There is no `mastra` skill: the docs come with the packages.

- Mastra: `node_modules/@mastra/core/dist/docs/SKILL.md` lists the pages in `node_modules/@mastra/core/dist/docs/references/`. Other `@mastra/*` packages, such as `@mastra/pg`, have the same `dist/docs/` folder.
- Mastra Factory: `node_modules/@mastra/factory/README.md`.
- Online: [Mastra Documentation](https://mastra.ai/llms.txt). It can describe a newer version than the installed one.

## Rules

- Register all agents, tools, workflows, and scorers in `src/mastra/index.ts`
- Use the `dev` and `build` scripts from `package.json` instead of running `mastra dev` / `mastra build` directly
- Run `npm run check` and `npm test` before each PR. The tests of the findings table need PostgreSQL: run `npm run db:up` and set `FINDINGS_TEST_DATABASE_URL=postgres://factory:factory@localhost:54330/factory`. Without it, they skip.

## Run the server

`npm run dev` serves only the Factory UI and the API, at http://localhost:4111. It does not serve Mastra Studio, and the build does not include it. The API answers 401 without a WorkOS sign-in.

## Boards and stages

- `src/mastra/boards/` defines two boards. Each start writes them into every project with `factory.upsertBoard()`, so changes to them in the Factory UI are lost. Change the boards in the code.
  - The Main board (key `work`) takes the issues of people. It is Factory's Work board with no Triage.
  - The Automations board (key `automations`) takes the issues of the automated inputs. Its working stages start on their own, and Planning approves its own plan.
  - The Hotfix board (key `hotfix`) runs the hotfix process of opencrvs-core: an original pull request into `release/<line>`, then forward-merge pull requests to the newer lines and to `develop`, then the patch release. FACTORY_HOTFIX_LINES turns it on, and index.ts writes it only when the lines and their branches pass the check at start. The code is in `hotfix/`. `hotfix/rules.ts` replaces Factory's merged and closed pull request rules for the cards of this board only, and reads the pull requests on GitHub by their branch names (`hotfix/<issue>-<line without dots>`, `hotfix/<issue>-into-<target without dots>`). These rules run only for a pull request that Factory links to the card. A pull request in another repository than the issue gets its link only from its provenance, and Factory records the provenance only when the output of the command that ran `gh pr create` has exactly one pull request URL. So the skills tell the agent to open each pull request with a command of its own. `hotfix/sweep.ts` is the backstop: every 10 minutes it reads the pull requests of each card in Waiting for merges and queues the move that the rules would make. No phase after Building may list `pr-review` in its moves, or Factory takes it as the build phase.
    - The security mode (`hotfix/security.ts`) takes the hotfix issues of opencrvs/security. Their pull requests go into opencrvs/opencrvs-embargo, which must be linked to the Factory project, so that Factory sends their events to the card. Factory attaches a pull request to a card only when the pull request is in the repository of the issue, so the rule `pullRequestOpened` in `hotfix/rules.ts` attaches the pull requests of a security card (embargo and public) to the card. Without it, each gets a card of its own on the Main board, and the security card cannot enter Review ("Review holds only cards with a pull request"). The rule applies only to a pull request that has no card yet, and only when Factory found the card by the provenance of the pull request. The release branches and `develop` of the embargo repository are copies of opencrvs-core: before each branch, the factory replaces the embargo branch with the public one (a forced push with a lease). When the embargo branch has a fix of the factory whose public pull request is not merged yet, it merges the public branch into the embargo branch instead (a push without force), so that the fix stays. When that merge has conflicts, the agent resolves them, pushes the merge to `sync/<issue>-<base without dots>-<core head>` and opens a sync pull request into the embargo branch, and the card goes to Needs a person. While a sync pull request into a branch is open, the factory makes no branch from it. A person must merge it with a merge commit: after a squash or a rebase, the embargo branch does not have the head of the public one. The rule `pullRequestMerged` in `hotfix/rules.ts` then moves the card back to Forward merge, or to Building. The sweep does not make this move. A sync branch does not start with `hotfix/`, so `undisclosedFixes()` does not take a sync pull request for a fix. After the last embargo merge, the card waits in Waiting for disclosure. Only a person moves it to Disclose, which opens the public pull requests from `security/<issue>-<base without dots>`. Each has one commit with the neutral message "Security fix for <target>" (`neutralCommitCommand()` in `hotfix/tools.ts`), so no text of the embargo repository goes public, and the embargo pull requests can have titles that say what they fix. Changes to public repositories with no private copy stay on the security issue as patches until then. A second worker of `issue-status.ts` sets the Status of the security issues on the Security project (FACTORY_HOTFIX_SECURITY_PROJECT, default `opencrvs/17`) as their cards move (`hotfix/project-status.ts`).
- The board tests run `compileStoredBoard()` and `codeBehaviourConflicts()` from `@mastra/factory/boards/stored-board`. `upsertBoard()` runs the same checks, and a board that fails them stops the start. A change that removes a phase also stops the start while a card is in that phase.
- Factory finds the pull request loop of a board by what its phases declare, not by the key `work`: the review phase is in the `review` context and grants `factory_review_source`. The intake routes for issue status events apply only to the cards on their own board.
- The skills of our own stages are folders in `src/mastra/factory-skills/`. A skill that a person edits in Settings › Skills takes precedence over the code. `GET /web/factory/skills?projectId=<project id>` returns the skills with the edits of that project.
- On GitHub, the Factory GitHub App is the author `opencrvs-factory[bot]`. Factory does not trust it as an author, so a rule for its issues tests `item.author`, not `item.trusted`.
- The issues of the automated inputs have no `source:` or `kind:` labels. The intake routes find them by their author, the input gate reads their source from the findings table, and the agents read their kind in the section `## Source` of the body. Factory cannot read the fields of a GitHub Project.

## The automated inputs

- An input finds and files. It uses no model, and it files each problem only through the tool `fileFinding` (`findings/`).
- The flaky-e2e input is in `flaky-e2e/`. `DailyInputIntegration` starts the workflow `flakyE2E` once a day. The workflow reads the `retries-shard-*` artifacts of `deploy-to-feature-environment.yml` in opencrvs-core (pull requests) and of `deploy-and-e2e.yml` in `opencrvs/opencrvs-testland-infrastructure` (develop), not of `opencrvs/e2e`. GitHub keeps these artifacts for 7 days, so the input keeps its own history in the tables `opencrvs_e2e_runs` and `opencrvs_e2e_test_attempts`.
- `FLAKY_E2E_DRY_RUN` is true until Riku turns it off. A run that a person starts can ask for a dry run, but cannot turn it off.

## Test pods

- With `FACTORY_E2E_RUNS_NAMESPACE`, `e2e-pods/` gives the agents the tools `e2e_run_test`, `e2e_test_result`, `e2e_environment_pods` and `e2e_environment_logs`. They use the service account of the factory pod. Its rights are in `environments/non-prod/factory/agent-pods.yaml` of `opencrvs/opencrvs-testland-infrastructure`.
- An agent runs as the same user as the server and can reach the Kubernetes API, so it can use those rights without the tools too. Give the service account no other rights.
- The test pod runs the tests with the Node.js of `.nvmrc` in opencrvs-core, as the CI job does, not the Node.js of the image. node-fetch 2 of the tests fails on Node.js 24 with "Premature close" when the E2E environment sends a gzip response.
- A pod on the node of Traefik cannot reach the public address of the E2E environment, because Traefik takes the ports 80 and 443 of that node as host ports. So a test pod never runs on the node of Traefik.
- A test pod and an E2E run of CI share the E2E environment, and CI clears its data. `e2e_run_test` refuses to start while a CI run uses it, and `e2e_test_result` warns when a CI run started during the test.

## The GitHub App

- The Factory GitHub App (`opencrvs-factory`) can write issues, pull requests, contents, workflows and organization projects. It can only read commit statuses and checks, so it cannot post a commit status or a check run.
- `review-level/review-level.ts` gives each Factory pull request in opencrvs-core a review level as a GitHub callout (`> [!TIP]`, `> [!IMPORTANT]` or `> [!WARNING]`) at the top of the description, and review comments on the lines to read. It uses no labels. It sets the commit status "Review level" only when the app may write commit statuses.
- The GitHub CLI in the image uploads images and videos to a pull request with `gh pr edit --attach` (gh 2.106.0).
