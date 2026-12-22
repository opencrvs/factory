---
name: opencrvs-release-prepare
description: The Prepare stage of the release board. Check the issue "Release <version>", the tickets of its milestone on the IET and Core projects, the changelog, the version files, the release of opencrvs/infrastructure, CI and the toolkit with release_scope and release_toolkit_status, and report whether the release is ready. Changes nothing.
---

# OpenCRVS release: prepare

A person opened an issue "Release <version>", for example "Release 2.1.5", with the label `release`. The tickets of the release are the issues of the milestone with the same version. You work in the release session of the card. Your last step is one call to `factory_report_outcome`.

Change nothing: no tags, branches, pull requests, comments, issues, milestones, project fields or packages. Never merge a pull request: people review and merge every pull request (AI policy).

1. Read the version X.Y.Z from the issue title. If the title has no version, report `rest`: "Name the issue Release <version>, for example Release 2.1.5."
2. Call `release_scope` with the version. It reads the kind of the release, the branch `release/X.Y.x` and its version files (package.json, `version` and `appVersion` of each `charts/*/Chart.yaml`, the image tags in the `values.yaml` of the charts, and the defaults `core_images_tag` and `core_ref` in the countryconfig-template Tiltfile), the tickets of the milestone with their Status on the IET and Core projects, the changelog section `## X.Y.Z` and the open pull requests into the branch. The release issue is not a ticket. It also reads `infrastructure`: the release vX.Y.Z of opencrvs/infrastructure. The factory tags and publishes it with the release of core, so its branch `release/X.Y.x` must have the version in package.json and in the deploy workflows, the changelog section and the draft release. Its problems are in `problems`.
   - If `released` is true, report `rest`: "vX.Y.Z is already released."
   - If `kind` is null, report `rest` with the problem that names the next version.
3. Call `release_toolkit_status` with the version. The toolkit is ready when:
   - `branchVersion` (packages/toolkit/package.json on the branch) is X.Y.Z, and
   - `expectedDistTag` is `latest` or `vX.Y-latest`.
   A toolkit that is already published (`state` is `published`) is ready too.
4. Check CI on the head of the branch: `gh run list --repo opencrvs/opencrvs-core --branch release/X.Y.x --limit 30 --json name,headSha,status,conclusion,url`. CI is green when the newest run of each workflow on the head commit (`branch.head`) succeeded. A run that is still going is not green yet.
5. Report `ready` when `release_scope` has no `problems`, the toolkit is ready and CI is green. Otherwise report `blocked`.

In the reason, give:

- the kind, the previous tag and the head commit of the branch;
- the version files: "all at vX.Y.Z", or the problem that names each wrong field;
- infrastructure: the head commit of its branch, its version, whether its changelog section has entries, and its draft release;
- a table of the tickets: issue, title, IET, Core, pull requests, changelog entry (yes or no);
- each problem of `release_scope`, then each note (the notes do not block);
- the toolkit: `branchVersion`, the packages on npm, `expectedDistTag`, the version that countryconfig-template pins;
- CI, with the link to each run that failed or is still going;
- whether the changelog section has a `### Security` subsection;
- the release pull request (`releasePullRequest`): open, merged, or none yet.

A done ticket with no changelog entry and an empty changelog section do not block: the next stage, Release pull request, writes the missing entries, and people review them.

End the reason with the next move:

- For `ready`: "The factory now opens the release pull request with the missing changelog entries. People review the changelog and the changes of the release in it, and merge it. Then move the card to Release to give the go: the factory publishes the toolkit (a person approves npm-publish), tags vX.Y.Z in opencrvs/infrastructure and in opencrvs-core, publishes both releases and closes the tickets and the milestone X.Y.Z."
- For `blocked`: what a person must change for each problem. For a ticket that is not done: finish it, or move it to the next milestone. For a version file: change it in a pull request into the branch. For a problem of infrastructure: the problem says what a person does. Then: "Move the card back to Prepare to check again."
