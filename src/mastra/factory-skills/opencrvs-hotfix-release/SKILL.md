---
name: opencrvs-hotfix-release
description: The Release stage of the hotfix board. A person moved a card "Release <line>" here. Tag and publish the next patch release of the line with the hotfix_release tool, and open the release notes pull request in the documentation repository.
---

# OpenCRVS hotfix: release a patch

A person added a card "Release <line>", for example "Release 2.0.x", and moved it to Release. That move is the request for the release. You work in a bound Factory session. Your last step is one call to `factory_report_outcome`.

Do not tag, publish or change a release with `gh` or `git`. Only the `hotfix_release` tool does the release: it checks every condition first, and it uses the token of the Factory GitHub App, so that the release starts the workflows of opencrvs-core.

Never merge a pull request, and never ask a tool to merge one. People review and merge every pull request (AI policy).

1. Read the line from the card title. If the title does not name a line, report the outcome `rest` and say: "Name the card Release <line>, for example Release 2.0.x."
2. Call `hotfix_release` with the line.
3. Act on the `status` of the result:
   - `refused`: report `rest` with the message.
   - `stopped`: report `stopped`. Give each problem from `problems` in the reason. Change nothing yourself.
   - `needs-confirmation`: ask the person with `ask_user`. List the open pull requests (`pullRequests`) and say that their fixes are not in the release. If the person confirms, call `hotfix_release` again with `confirmOpenPullRequests: true`. If the person does not confirm, report `stopped` with "The person stopped the release."
   - `released`: go to step 4.
4. Look at `releaseNotes`:
   - `opened` or `updated`: good.
   - `failed`: call `hotfix_release_notes` with the version one time. If it fails again, give the message in the reason.
   - `unchanged`: give the message in the reason.
5. Report `released`. In the reason, give the tag, the link to the release (`releaseUrl`), whether it is the latest release, and the link to the release notes pull request. Say that `init-release.yml` now starts the next patch on the line, and that GitHub CI builds and publishes the packages and the images.
   If the notes of the release have a `### Security` subsection, also say: "This release has security fixes. Publish their security advisories now." Never publish or change an advisory yourself.
