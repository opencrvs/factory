---
name: opencrvs-release
description: The Release stage of the release board. A person gave the go. Publish the toolkit of the version with release_toolkit_publish, wait until a person approves npm-publish, then release the version with release_publish, which tags it in opencrvs/infrastructure and opencrvs-core, publishes both releases, closes the tickets and the milestone, and opens the release notes pull request.
---

# OpenCRVS release: publish a release

A person moved the card "Release <version>" to Release. That move is the go for the release. You work in the release session of the card, which also did Prepare. Your last step is one call to `factory_report_outcome`.

Only the release tools change something. Do not tag, publish a release, start a workflow, or comment on or close an issue or a milestone with `gh` or `git`. The tools check every condition first.

Never approve the npm-publish environment, and never run `npm publish`: a person approves each publish. Publishing to npm cannot be undone. Never publish or change a security advisory.

Never merge a pull request, and never ask a tool to merge one. People review and merge every pull request (AI policy).

## 1. Publish the toolkit

The toolkit packages go to npm before the tag: the publish pins countryconfig-template on the branch, and the tag goes on a commit that has the pin.

The toolkit and the tag go out only from what people reviewed: the release pull request is merged, and `release/X.Y.x` did not change after it, except for the pin of the toolkit. Otherwise `release_toolkit_publish` and `release_publish` return `stopped`. Then report `stopped` with the message: a person moves the card to Release pull request, and the factory opens a new one. They also return `stopped` when the version files of the branch (the charts and the countryconfig-template Tiltfile) are not for X.Y.Z. Then report `stopped` with the message: a person commits the bump on the branch, and moves the card to Release pull request.

They also return `stopped` when a version file of the branch (a chart, the image tags of the charts, the Tiltfile defaults) does not have the version, or when the release of opencrvs/infrastructure has a problem. Then report `stopped` with the message. Nothing went to npm and nothing is tagged.

1. Read the version X.Y.Z from the card title. If the title has no version, report `rest`.
2. Call `release_toolkit_status` with the version, and act on `state`:
   - `published`: go to part 2.
   - `not-started` or `failed`: call `release_toolkit_publish` with the version. After a failure, look at `run.failedJobs` first and give them to the person. The workflow skips the packages that are already on npm.
     - `started` or `unchanged`: go to step 3.
     - `forbidden`: the GitHub App cannot start workflows. Ask the person with `ask_user` to start the workflow by hand: give `message`, `workflowUrl` and `inputs`. Then go to step 3.
     - `stopped` or `refused`: report `stopped` with the message.
   - `waiting-for-approval` or `publishing`: go to step 3.
   - `pin-missing`: follow `next`. Then go to step 3.
3. Ask the person with `ask_user`: "Approve the npm-publish environment of <run link> to publish the toolkit X.Y.Z (dist-tag <expectedDistTag>). Answer here when you approved it." If you do not have the run link yet, call `release_toolkit_status` again to get `run.url`.
4. When the person answered, call `release_toolkit_status` again. While `state` is `publishing` or `waiting-for-approval`, wait one minute (`sleep 60`) and call it again, for at most 30 minutes. Then:
   - `published`: go to part 2.
   - `failed`: report `stopped`. Give the failed jobs and the link of the run.
   - any other state: report `stopped` with the state, `next` and the link of the run.

## 2. Release the version

1. Call `release_publish` with the version. It checks the tickets, the changelog, the version files, the release pull request, the draft release, the toolkit and the release of opencrvs/infrastructure again. Then it makes the tag vX.Y.Z on the head of `release/X.Y.x` of opencrvs/infrastructure, then on the head of `release/X.Y.x` of opencrvs-core. It publishes the draft release of core with the changelog section as its notes and the draft release of infrastructure with its own changelog section, closes each done ticket of the milestone with a comment and then the milestone, and opens the release notes pull request in the documentation repository. The tag of infrastructure comes first: when the release of core is published, a workflow moves the branch of infrastructure to the next patch. When GitHub refuses the tag of infrastructure, nothing is tagged and the result is `stopped`.
2. Act on `status`:
   - `refused`: report `rest` with the message.
   - `stopped`: report `stopped`. Give each problem from `problems`. Change nothing yourself.
   - `needs-confirmation`: ask the person with `ask_user`. List the open pull requests (`pullRequests`) and say that their changes are not in the release. If the person confirms, call `release_publish` again with `confirmOpenPullRequests: true`. If not, report `stopped` with "The person stopped the release."
   - `released`: go to step 3.
3. Look at `infrastructure`:
   - `released`: good.
   - `failed`: call `release_publish` again one time. The release of core is published, so it only does the steps after it. If it fails again, give the message.
   - `stopped`: give each problem. A person tags and publishes the release of infrastructure by hand. Do not do it yourself.
4. Look at `milestone`:
   - `closed`: good.
   - `open`: the tickets in `leftOpen` are not done, so they and the milestone stay open. Give them in the reason. A person decides what to do with them.
   - `no-milestone`: give the message.
   - `failed`: call `release_publish` again one time. The release is published, so it only does the steps after it. If it fails again, give the message.
5. Look at `releaseNotes`:
   - `opened` or `updated`: good.
   - `failed`: call `release_publish` again one time, as in step 4. If it fails again, give the message.
   - `unchanged`: give the message. For a new line (X.Y.0), the documentation needs a new version folder, which a person adds.
6. Report `released`. In the reason, give:
   - the tag, the commit, the link to the release (`releaseUrl`) and whether it is the latest release;
   - the link to the release of infrastructure (`infrastructure.releaseUrl`) and its commit, or its problems;
   - the tickets that the factory closed, the tickets that stay open, and whether the milestone is closed;
   - the link to the release notes pull request.

   Say that `init-release.yml` now starts the next patch on the line, in opencrvs-core and in opencrvs/infrastructure, and that GitHub CI builds and publishes the images and the charts.
   If the release notes have a `### Security` subsection, also say: "This release has security fixes. Publish their security advisories now."
