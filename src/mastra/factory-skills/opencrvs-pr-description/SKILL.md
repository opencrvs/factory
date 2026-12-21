---
name: opencrvs-pr-description
description: Write the description of a pull request of the OpenCRVS factory in opencrvs-core. It gives the review level, the proof and the other parts that a reviewer needs to decide from the description alone.
---

# The description of a factory pull request in opencrvs-core

The goal: in most cases, a reviewer decides from the description alone. The description also says clearly when a person must read the code.

No person approves the draft. Post it when it is ready. Write in Simplified Technical English: short sentences, active voice and common words.

Keep it short. A person must be able to read the description in one minute:

- Write about 20 lines of text or less, without the callout, the images and the videos.
- Give each fact one time. Do not repeat a fact of one section in another section.
- Use a table only when it is shorter than the same text in a list.
- Open the pull request only with the complete description. Never open it with a placeholder, such as "The full description follows".

## The review level

The description starts with a GitHub callout that gives the review level. Use one of these three:

```markdown
> [!TIP]
> Review level: proof. The proof in the description is enough, so no code reading is needed.
```

```markdown
> [!IMPORTANT]
> Review level: marked. Read only the lines that the review comments of the factory mark.
```

```markdown
> [!WARNING]
> Review level: full. Read all the code. <the reason in one line>
```

| Level    | When                                                                                     |
| -------- | ---------------------------------------------------------------------------------------- |
| `proof`  | All the proofs are there and no changed file is in an area below.                        |
| `marked` | A changed file is in an area of the level `review:marked`, and in no `review:full` area. |
| `full`   | A changed file is in a `review:full` area, a proof is missing, or the diff is too large. |

The areas:

- `review:full`, **Database migrations and schema:** `packages/migration/`, `packages/toolkit/src/migrations/`, and the `schema` folders of `packages/events/src/storage/postgres/`.
- `review:full`, **How records are stored and indexed:** `packages/events/src/storage/`, `packages/events/src/service/indexing/`, `packages/events/src/service/deduplication/`.
- `review:full`, **Authentication, scopes and request signing:** `packages/auth/`, `packages/events/src/service/auth/`, each `scopes.ts` in `packages/commons/src/`, `packages/commons/src/request-signing/`, `packages/toolkit/src/scopes/`.
- `review:full`, **The public API of @opencrvs/toolkit:** `packages/toolkit/src/`, `packages/toolkit/package.json`.
- `review:full`, **Dependencies:** each `package.json`, `pnpm-lock.yaml`.
- `review:full`, **Infrastructure:** `charts/`, each `Dockerfile`, `docker-compose*.yml`.
- `review:full`, **CI and the merge gates:** `.github/workflows/`, `.github/scripts/`.
- `review:marked`, **Context files for agents:** each `AGENTS.md` and `CLAUDE.md`, `CONTEXT.md`, `docs/coding-standards/`, `docs/adr/`, `docs/agents/`, `.claude/`.

A diff of more than 400 changed lines (without `pnpm-lock.yaml` and snapshots) is `full`. You can give a higher level than the areas give, with the reason. Never give a lower one.

## The lines to read

Point the reviewer to the changed lines in the areas above with review comments, as a reviewer would. Right after you open the pull request, post one review of the type "Comment", with a comment on each part to read and the reason in one sentence. Put the review in a file, for example `review.json`:

```json
{
  "event": "COMMENT",
  "body": "The lines to read first.",
  "comments": [{ "path": "AGENTS.md", "line": 42, "side": "RIGHT", "body": "A new fact about the E2E environment. Check that it is true and short." }]
}
```

Post it with `gh api repos/opencrvs/opencrvs-core/pulls/<number>/reviews --input review.json`. `line` is the line number in the new version of the file, and it must be a changed line or a line near one.

After you open the pull request, the factory checks it every few minutes:

- It writes the callout again when it is missing, or when it gives a lower level than the changed files need. It never lowers the level.
- It comments on the first changed line of each file in an area that has no review comment of the app.
- When the GitHub App can write commit statuses, it sets the status "Review level". The status fails while a section below is missing or empty, and while a `full` pull request has no approval from a reviewer of `.github/workflows/claude-review.yml`.

## The template

Copy this template. Put the callout of your level at the top, and replace each comment with the text that it asks for. Keep the headings as they are.

```markdown
> [!TIP]
> Review level: proof. The proof in the description is enough, so no code reading is needed.

## What changed

<!-- What was wrong and what changed, in two sentences or less. A person who does not read code must understand it. Link the issue with "Closes #<number>". -->

## Proof

<!-- Give each proof that fits the change:
- Videos: one before the fix and one after it, with the same steps and a caption for each step. Record them with Playwright.
- The new test: its name, a link to the CI run where it fails on the base commit, and a link to the run where it passes on this pull request.
- A flaky test: the result of the reproduction command before and after the fix, for example "6 failures in 30 runs" and "0 failures in 30 runs".
- A visual change, for example a certificate, a PDF or a screen: a screenshot before the fix and one after it.
- A bug with no UI: the request and the response, or the log lines, from before and after the fix.
Give each proof in one line, with its link. Do not add measurements that the screenshots or the test already show. -->

## Root cause

<!-- One sentence, with links to the commit and the pull request that caused the problem. -->

## Affected versions

<!-- One line: the release branches that have the problem, or "Not applicable" and the reason, for example for a flaky test. Add a table only when a backport pull request exists:
     | Release branch | Backport PR |
     | -------------- | ----------- | -->

## Scope

<!-- A list of the changed files or areas, one line each, five lines or less. Then "Not in this PR:" and the related problems that this pull request does not fix, in one line. -->

## Review agent result

<!-- The Review stage of the factory fills this in. Leave the comment when you open the pull request. -->

## What the factory learned

<!-- "Nothing" in most cases. Otherwise, one line for each context file that this pull request changes: the fact that was missing or wrong. -->
```

## The changelog entry

When the change needs an entry in `CHANGELOG.md`, write it with the `opencrvs-changelog` skill. The entry becomes a part of the release notes, so keep it short. When countries need a detail that is not in the entry, for example an example of the new configuration or a query that finds the data to repair, put it in `## What changed` as a short code block. Give no other details of the code.

## The proof

- Collect the "before" half before the first edit, because the edit removes the old behaviour.
- Put the videos and the screenshots in the description with `gh pr edit <number> --attach ./before.webm --attach ./after.webm`. A video shows as a player. In the body, refer to each file by its local path, and gh puts the URL of the upload in its place.
- If `gh pr edit` fails on opencrvs-core, upload with `gh pr comment <number> --attach ./before.webm --attach ./after.webm --body "Before and after"`, and link that comment in `## Proof`.
- Never push a branch or a commit to hold images or videos. If both commands fail, say so in `## Proof`.

## Posting

- Pass the body from a file. An inline body breaks backticks.
- To change the body later, use the REST API: `gh api -X PATCH repos/opencrvs/opencrvs-core/pulls/<number> -F body=@<file>`.
