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
