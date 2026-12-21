---
name: opencrvs-release-pull-request
description: The Release pull request stage of the release board. Write a changelog entry for each done ticket of the milestone that has none, make the commit on release-pr/X.Y.Z with release_pull_request, and open the release pull request into release/X.Y.x. In it, people review the changelog and the changes of the release before the go.
---

# OpenCRVS release: the release pull request

Prepare found the release "Release <version>" ready. Before the go, people review the changelog and the changes of the release one more time, in the release pull request from `release-pr/X.Y.Z` into `release/X.Y.x`. You work in the release session of the card, which also did Prepare. Your last step is one call to `factory_report_outcome`.

Change the repository only with `release_pull_request` and the one `gh pr create` command that it returns. Do not push, tag or comment, and do not change an issue, a milestone or a project field. Never push to `release-pr/X.Y.Z` yourself. Never merge a pull request: people review and merge every pull request (AI policy).

1. Read the version X.Y.Z from the card title.
2. Call `release_scope` with the version.
   - If `problems` is not empty, report `blocked` with the problems: something changed after Prepare.
   - If `releasePullRequest.open` is set, report `opened` with its link: people review it.
   - If `releasePullRequest.reviewed` is true, report `reviewed`.
3. Find the done tickets with no changelog entry: `done` is true and `inChangelog` is false. For each one:
   - Read the ticket and its pull requests that are merged into `release/X.Y.x`:
     - `gh issue view <number> --repo opencrvs/opencrvs-core --comments`
     - `gh pr view <number> --repo opencrvs/opencrvs-core`
     - `gh pr diff <number> --repo opencrvs/opencrvs-core`, when the description does not say what changed.
   - Write one entry, like the other entries of CHANGELOG.md:
     - Say what changed for the people who use, configure or deploy OpenCRVS, not how the code changed. Start with the result, for example "A time field no longer fills in a time when the user leaves it empty."
     - When a country configuration or a deployment must do something, say what, for example a command to run or a setting to change.
     - Use short sentences in the present tense. Put the names of commands, files, settings and fields in backticks.
     - End the entry with the link to the ticket, for example `[#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)`.
     - Write it on one line, with no bullet.
   - Choose the subsection: `Bug fixes` for a fix, `Improvements` for a new or better function, `Breaking changes` when a country configuration or a deployment must change to keep working. Never `Security`: people write the entries of security fixes. Skip a security fix with the reason "A security fix: people write its entry."
   - Skip a ticket only when it changes nothing for the people who use, configure or deploy OpenCRVS, for example a change of CI or of tests only. Give the reason. People read it in the pull request.
   - Do not guess. If you cannot find what the ticket changed, skip it with the reason "The factory could not find what changed. Write the entry on this branch."
4. Call `release_pull_request` with the version, `entries` and `skipped`. When no entry is missing, call it with none: it makes an empty commit, so that people can still review the release. Act on `status`:
   - `branch-ready`: go to step 5.
   - `open`: report `opened` with the link.
   - `reviewed`: report `reviewed`.
   - `stopped`: if the problems are about your entries or the skipped tickets, correct them and call the tool again, at most two times. Otherwise report `blocked` with the problems.
   - `refused`: report `blocked` with the message.
5. Write `body` to a file, for example `/tmp/release-pr-X.Y.Z.md`. Then run the command in `next`, with `<file>` replaced by the path of that file. Run it as a command of its own, not with `&&`, `;` or in a loop. Factory links the pull request to the card only when the output of the command has exactly one pull request URL. If the command fails, report `blocked` with its output.
6. Report `opened`. In the reason, give:
   - the link to the pull request;
   - each entry that you added, with its subsection;
   - each ticket that you skipped, and why;
   - "People review the changelog and the changes of the release in this pull request, and merge it. The merge moves the card to Waiting for go. Then move the card to Release to give the go."
