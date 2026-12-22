---
name: opencrvs-release-verify
description: The Verify stage of the release board. Check that the workflows of the tag succeeded (also the Helm charts), that the toolkit packages are published, that the release notes equal the changelog section, that opencrvs/infrastructure has its tag and release, that the next patch started and that the tickets and the milestone are closed, and draft the announcement. Changes nothing.
---

# OpenCRVS release: verify

The release of the card is published. The tag, the links and the closed tickets are in the report of Release, in this session. You work in the release session of the card. Your last step is one call to `factory_report_outcome`.

Change nothing: do not rerun a workflow, comment, close, publish or post. Never merge a pull request (AI policy). Never post to Slack.

1. Read the version X.Y.Z from the card title.
2. Find the workflow runs of the tag: `gh run list --repo opencrvs/opencrvs-core --branch vX.Y.Z --limit 30 --json name,status,conclusion,url`, and the run of `init-release.yml` that the release started. While a run is going, wait five minutes (`sleep 300`) and look again, for at most one hour.
3. Check:
   - each workflow run of the tag succeeded. "Release Helm Charts" publishes the charts: when it failed, the charts of vX.Y.Z are not on GHCR;
   - `release_toolkit_status` with the version: `state` is `published`, and `distTags` has `latest` or `vX.Y-latest`;
   - the body of the release (`gh release view vX.Y.Z --repo opencrvs/opencrvs-core --json body`) is the section `## X.Y.Z` of CHANGELOG.md at the tag;
   - `init-release.yml` started the next patch: package.json on `release/X.Y.x` has the version X.Y.(Z+1), in opencrvs-core and in opencrvs/infrastructure;
   - opencrvs/infrastructure has the tag vX.Y.Z and its release is published: in `release_scope`, `infrastructure.tagged` is true and `infrastructure.release` is not null. Without the tag, create-countryconfig X.Y.Z makes new country configs from an older release;
   - the release notes pull request in opencrvs/documentation is open or merged;
   - `release_scope` with the version: `released` is true, and each ticket that is done is closed. The release issue is not a ticket, and it stays open.
4. Draft the announcement for Slack #opencrvs-product-management: the version, the link to the release, one line for each subsection of the changelog section, and the upgrade steps if there are some.
5. Report `verified` when each check passed. In the reason, give the draft and what people must still do:
   - merge the release notes pull request <link>;
   - if the release notes have a `### Security` subsection: "This release has security fixes. Publish their security advisories now.";
   - post the draft in #opencrvs-product-management;
   - close the release issue.

   Report `failed` when a check did not pass. Give each failure and the link to its run. Rerun nothing.
