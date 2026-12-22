---
name: opencrvs-trivy
description: The rules for an issue of the Trivy scan (opencrvs/security, label trivy) on the Automations board, from Triage to Review. The issue is private, and the pull request in opencrvs-core is public.
---

# OpenCRVS Trivy findings

Trivy found a vulnerable package, or a misconfiguration, in opencrvs-core or its images. The workflow `trivy-scan.yml` of `opencrvs/security` filed the issue. One issue is one fix. It has the vulnerabilities, the fixed versions and the places.

The rules of this skill replace the rules of the skill of the stage where they differ.

## The issue is private, the pull request is public

- Write each handoff and plan as a comment on the issue in `opencrvs/security`.
- Do the code work in the checkout of `opencrvs-core`, on a branch from `origin/develop`. The checkouts of all repositories are next to each other at the workspace root.
- In a public place (a branch name, a commit, the pull request, a review), write only what is public already: the name of the package, the versions, the CVE number and its link, or the id of the Trivy check. Never write if or how the vulnerability affects OpenCRVS, and never copy text of the issue or its comments.
- Never add the issue to the project "OpenCRVS Core" (`opencrvs/4`), and set no fields there. That project is public.

## Triage

Do not look for duplicates of the issue and do not set Severity or Priority: the scan did both. Do these checks instead, on the current `develop`:

1. **Is it fixed already?** Compare the installed versions with the fixed versions: `pnpm-lock.yaml` and `packages/countryconfig-template/pnpm-lock.yaml` for a dependency, `packages/Dockerfile.base` and the other Dockerfiles for an OS package, or the file for a misconfiguration. When all are fixed, close the issue as completed and report `done`. Trivy files a new issue if it still finds the problem.
2. **Does Renovate fix it?** Run `gh pr list --repo opencrvs/opencrvs-core --state open --author app/renovate --json number,title,url`. When an open pull request updates this package to a fixed version, link it in the handoff and report `rest`. Never open a second pull request for the same update.
3. **Must the fix stay secret?** Check if OpenCRVS uses the vulnerable part of the package, and if a person without a login can reach it. When a person without a login can reach it, or when you are not sure, report `needs-person` before anything is public. A person then decides about the embargo.

Otherwise, report `advance`.

## Root cause

There is no failing test and no `git bisect`. Set no project fields.

- **A dependency:** run `pnpm why -r <package>` in each workspace that has it. Write down which direct dependency brings in each vulnerable version, and if it runs in production or only in development.
- **An OS package or a bundled package of an image:** find the base image or the install command that brings it in.
- **A misconfiguration:** list the files, and what the service writes or needs, so that the fix does not break it.

Report `advance` when you know what to change.

## Planning

Take the first way that works:

1. Update the direct dependency to a version that brings in the fixed package.
2. Update only the lockfile, when the version range permits the fixed version.
3. Add an override, in the way that the repository already uses, with a comment that says when to remove it.

Update to the smallest version that fixes every vulnerability of the issue. Report `needs-person` when there is no such version, when the update needs a breaking change for countries, or when the only way is an entry in `.trivyignore.yaml`. Only a person decides to accept a vulnerability.

## Building

- After a change of a dependency, run a full `pnpm install` at the root. `packages/countryconfig-template` has its own lockfile: run `pnpm install --ignore-workspace` there. Check that the diff of the lockfiles has no unrelated updates.
- Open the pull request into `develop`. In the description, write `Closes opencrvs/security#<number>`, with the repository. `Closes #<number>` closes a different issue in opencrvs-core.
- **Proof:** the installed versions before and after, from the lockfile or the image, next to the fixed version of each vulnerability. Give the link to the CI run. No video and no new test are necessary, except when you change code.
- **Root cause:** only which dependency or base image brings in the package.

## Review

- Compare the versions in the lockfiles or the Dockerfiles of the head commit with the fixed versions in the issue. Every place in the issue must have a fixed version. In the result table, write "No test" for the two test rows, and give this check in the note.
- Check that nothing public says if or how the vulnerability affects OpenCRVS. If it does, that is a fail.
- Read the release notes of each major update for breaking changes.
