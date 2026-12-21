---
name: opencrvs-changelog
description: How to write an entry of CHANGELOG.md in opencrvs-core. The section of a version becomes the notes of its GitHub release and of the documentation, so each entry is short and easy to read for the people who run, configure and upgrade OpenCRVS. Load it before you add or change an entry.
---

# OpenCRVS changelog entries

The section `## X.Y.Z` of `CHANGELOG.md` becomes the notes of the GitHub release and the release notes of the documentation. People read it to decide what the release changes for them and what they must do when they upgrade. Write each entry for them: the implementers, the developers of a country configuration and the system administrators. Do not write it for the developers of opencrvs-core: they read the pull request.

## The form of an entry

```markdown
- **<What changed, in one short sentence>.** <At most two short sentences: what the reader sees now, and who it affects.> **Action:** <what the reader must do, in one sentence>. [#<issue>](https://github.com/opencrvs/opencrvs-core/issues/<issue>)
```

- Start with the lead in bold: what changed, as the reader sees it, in at most 15 words. Use the present tense: "now shows", "no longer saves", "stays empty".
- Then give at most two short sentences: what the reader sees now, and who it affects. Give the old behaviour only when the reader needs it to recognize the problem.
- Add `**Action:**` only when the reader must do something: a step of the upgrade, a change to the country configuration, or a repair of data. Write one sentence. For a long procedure, say where it is: "The pull request shows how." or a link to the documentation.
- End with the link to the issue (or to the pull request when there is no issue).
- Write the entry on one line. At most 60 words, without the link. Most entries need 20 to 40.

## What to leave out

The release notes are not the place for how the code works. Leave out:

- the names of internal functions, services, packages and files, and the order of the steps in the code;
- the history of the problem, step by step;
- SQL queries, long code examples and the full list of changed settings;
- tests, refactors and CI changes, which get no entry.

Name only what the reader sees, types or configures: labels of the UI in quotes, and commands, configuration fields, environment variables and API names in backticks.

Put a detail that the reader or the documentation needs (an example of the configuration, or a query that finds the data to repair) in the description of the pull request, as a short code block. The link at the end of the entry goes there, and the documentation work of the release reads it.

## The subsection

- `### Breaking changes`: the reader must change a country configuration or a deployment to keep it working.
- `### Improvements`: something new, or something that works better than before.
- `### Bug fixes`: something that was wrong works correctly now.
- `### Security`: a security fix. The entry never describes the vulnerability: use the neutral words of the `opencrvs-hotfix` skill, with no bold lead and no link. The release pull request never writes a Security entry.

Use the subsections in this order. One ticket that changes several things of the same command or screen gets one entry, not one entry for each change.

## Examples from 2.1.5

Too long (125 words), with the internal steps of the code and a SQL query:

> Store the signature that an administrator attaches when they create a user. Before, the client did not upload the file, and the user was saved with a path to a file that did not exist. Other sessions showed a broken image [...] Now the user editor chooses the id of the new user, uploads the signature to `users/<id>/`, and sends the id to `user.create`. [...] To find these users: `SELECT id FROM app.users WHERE signature_path LIKE 'users/tmp-%';`

Better (50 words):

```markdown
- **The signature of a new user is saved.** When an administrator created a user with a signature, the file was not stored, so certificates showed a broken image. **Action:** add the signature again for the users that got one before this release. The pull request shows how to find them. [#14350](https://github.com/opencrvs/opencrvs-core/issues/14350)
```

Too long (121 words), with how the server and the browser disagree:

> The events service no longer runs the code of a `customClientValidator` from the country configuration. Only the browser runs this code. On the server the check counts as passed, in field validations and in action conditionals. Before, the service ran the code in its own process [...]

Better (50 words):

```markdown
- **The events service no longer runs `customClientValidator` code.** Only the browser runs it, so a validator can no longer block an action on the server. **Action:** move each check that the server must enforce to an action confirmation endpoint, and do not use `customClientValidator` in a SHOW or ENABLE conditional. [#14665](https://github.com/opencrvs/opencrvs-core/issues/14665)
```

Too long (87 words): the entry of #14690 told the old behaviour step by step. Better (32 words):

```markdown
- **An empty time field stays empty.** Time of birth and time of death no longer save `01:00` or `00:00` when the user leaves them empty, and a required time field shows "Required". [#14690](https://github.com/opencrvs/opencrvs-core/issues/14690)
```
