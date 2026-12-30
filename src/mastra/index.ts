/**
 * Self-hosted Mastra entry for Mastra Factory.
 *
 * Every service is chosen explicitly here and runs on infrastructure you
 * operate: PostgreSQL for storage and recall vectors, WorkOS for sign-in, a
 * GitHub App for source control, and local sandboxes that run agent commands
 * on this machine. Swap any instance for another provider to change it.
 *
 * `mastra build` requires the entry to export a `Mastra` instance named
 * `mastra` constructed by a literal `new Mastra(...)` in THIS file — which is
 * why the factory returns constructor args from `prepare()` instead of the
 * instance.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { Mastra } from '@mastra/core/mastra';
import { createFactorySecretEncryption, LocalFactorySandbox, MastraFactory } from '@mastra/factory';
import type { FactoryIntegration } from '@mastra/factory';
import { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { SlackIntegration } from '@mastra/factory/integrations/slack/integration';
import type { AuditStorage } from '@mastra/factory/storage/domains/audit/base';
import type { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';
import { PgFactoryStorage, PgVector } from '@mastra/pg';

import { ApproverReviewIntegration, githubAppReviewer, parseGithubLogins } from './approver-review';
import { appLogin, AUTOMATIONS_BOARD_KEY, automationsBoard, isAutomatedWorkItem, NEEDS_PERSON_PHASE, START_LABEL } from './boards/automations';
import { HOTFIX_BOARD_KEY, HOTFIX_PHASES, hotfixBoard } from './boards/hotfix';
import { mainBoard } from './boards/main';
import { RELEASE_BOARD_KEY, RELEASE_PHASES, releaseBoard } from './boards/release';
import { RENOVATE_BOARD_KEY, renovateBoard } from './boards/renovate';
import { githubAppE2EPods } from './e2e-pods/github';
import { E2EPodsIntegration } from './e2e-pods/integration';
import { parseE2EPodsConfig } from './e2e-pods/job';
import { inClusterKube } from './e2e-pods/kube';
import { createFileFindingTool, DEFAULT_DAILY_LIMIT } from './findings/file-finding';
import { githubAppFindings, parseRepositoryRef } from './findings/github';
import { PgFindingStore } from './findings/store';
import { githubAppFlakyE2E } from './flaky-e2e/github';
import { DailyInputIntegration } from './flaky-e2e/schedule';
import { FLAKY_E2E_SOURCE } from './flaky-e2e/score';
import { parseFlakyE2ESettings } from './flaky-e2e/settings';
import { PgFlakyE2EStore } from './flaky-e2e/store';
import { createFlakyE2EWorkflow } from './flaky-e2e/workflow';
import { InputGateIntegration, githubAppLabels, parseInputsOff } from './input-gate';
import { githubAppReviewLevel, ReviewLevelIntegration } from './review-level/review-level';
import { CORE_RISK_MAP, REQUIRED_SECTIONS } from './review-level/risk-map';
import { checkHotfixConfig, checkSecurityConfig, parseHotfixConfig, repositoryName, type HotfixConfig, type RepositoryRef, type SecurityConfig } from './hotfix/config';
import { githubAppDocs, githubAppHotfix, type HotfixGithub } from './hotfix/github';
import { factoryCardOf, HotfixIntegration } from './hotfix/integration';
import { hotfixGithubRules, type HotfixRulesOptions } from './hotfix/rules';
import { HotfixSweepIntegration } from './hotfix/sweep';
import { parseSecurityProject, securityStatusSteps } from './hotfix/project-status';
import { issueRefOf, readSecurityStatus, type SecuritySites } from './hotfix/security';
import { readHotfixStatus } from './hotfix/status';
import { githubAppIssueStatus, IssueStatusIntegration, parseProjectRef } from './issue-status';
import { RELEASE_CONFIG } from './release/config';
import { githubAppRelease, npmRegistry } from './release/github';
import { ReleaseIntegration } from './release/integration';
import { releaseGithubRules } from './release/rules';
import { pullRequestCardOf } from './renovate/card';
import { RENOVATE_CONFIG } from './renovate/config';
import { WORKER_PHASES } from './renovate/decide';
import { githubAppRenovate } from './renovate/github';
import { githubAppRenovateWrites } from './renovate/github-writes';
import { RenovateIntegration } from './renovate/integration';
import { npmLookup } from './renovate/npm';
import { PgPrescreenStore } from './renovate/store';
import { RenovateWorkerIntegration } from './renovate/worker';
import { githubAppPullRequestAssignee, PullRequestAssigneeIntegration } from './pull-request-assignee';
import { githubAppPullRequestLabels, PullRequestLabelsIntegration } from './pull-request-labels';
import { ClaudeReviewRequestIntegration, githubAppClaudeReviewRequest } from './claude-review-request';
import { removeIdleSessionFolders } from './session-cleanup';
import { PgQuestionStore } from './slack-question-store';
import { createSlackClient } from './slack-api';
import { SlackQuestionsIntegration } from './slack-questions';
import { trivyGithubRules } from './trivy/rules';
import { PatchedMastraAuthWorkos } from './workos-auth';

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required. See .env.example.`);
  return value;
}

/** Reads a whole number that is `min` or more, or returns the fallback when the variable is not set. */
function countEnv(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be a whole number that is ${min} or more.`);
  return value;
}

const sandboxRoot = join(homedir(), '.mastracode', 'web', 'sandboxes');

// Each session keeps a checkout of the repository, and Factory does not delete
// it. Delete the folders that nobody changed for some days. This must run
// before the server starts: see removeIdleSessionFolders. 0 turns it off.
await removeIdleSessionFolders(sandboxRoot, countEnv('FACTORY_SESSION_MAX_IDLE_DAYS', 7));

// TODO: drop the explicit sandbox once the `@mastra/factory` release that
// defaults it is `latest`. Until then `LocalFactorySandbox` needs its root and
// env spelled out. Only an allow-list of host variables reaches sandbox
// commands, so server secrets such as DATABASE_URL stay out of them.
const SANDBOX_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

function localSandbox(): LocalFactorySandbox {
  return new LocalFactorySandbox({
    root: sandboxRoot,
    env: Object.fromEntries(SANDBOX_ENV_KEYS.flatMap(key => (process.env[key] ? [[key, process.env[key]]] : []))),
  });
}

const databaseUrl = requiredEnv('DATABASE_URL');

/** Reads a variable that can be missing or empty. */
function optionalEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/**
 * Factory's Slack app. People mention it in a Slack thread to start a
 * session, after they link their Slack account to Factory one time. With
 * SLACK_QUESTIONS_CHANNEL_ID, agents can also ask the team blocking questions
 * in that channel, and read the replies in its threads (see slack-questions.ts).
 * Without SLACK_BOT_TOKEN, Factory has no Slack.
 */
function slackIntegrations(): FactoryIntegration[] {
  const botToken = optionalEnv('SLACK_BOT_TOKEN');
  if (!botToken) return [];
  const publicUrl = requiredEnv('MASTRACODE_PUBLIC_URL');
  const questionsChannelId = optionalEnv('SLACK_QUESTIONS_CHANNEL_ID');
  return [
    new SlackIntegration({
      mode: 'webhook',
      botToken,
      signingSecret: requiredEnv('SLACK_SIGNING_SECRET'),
      // "Sign in with Slack" links a Slack account to a Factory user.
      clientId: requiredEnv('SLACK_CLIENT_ID'),
      clientSecret: requiredEnv('SLACK_CLIENT_SECRET'),
      oidcRedirectBaseUrl: publicUrl,
      uiOrigin: publicUrl,
    }),
    ...(questionsChannelId
      ? [
          new SlackQuestionsIntegration({
            botToken,
            channelId: questionsChannelId,
            publicUrl,
            store: slackQuestionStore,
            cards: () => storage.getDomain<WorkItemsStorage>('work-items'),
            // After the team answers in Slack, the agent may move a card from Needs a person back to
            // the phase that asked. Not to a phase that only a person starts, such as Disclose or Release.
            resume: {
              from: NEEDS_PERSON_PHASE,
              to: {
                [AUTOMATIONS_BOARD_KEY]: ['triage', 'root-cause', 'planning', 'execute', 'pr-review'],
                [HOTFIX_BOARD_KEY]: [HOTFIX_PHASES.check, HOTFIX_PHASES.planning, HOTFIX_PHASES.build, HOTFIX_PHASES.review, HOTFIX_PHASES.forwardMerge],
              },
            },
          }),
        ]
      : []),
  ];
}

const storage = new PgFactoryStorage({ id: 'factory-storage', connectionString: databaseUrl });

const githubAppSlug = requiredEnv('GITHUB_APP_SLUG');
/** The issue author of the Factory GitHub App. The automated inputs file their issues as it. */
const factoryAppLogin = appLogin(githubAppSlug);

/**
 * The hotfix board for the release lines of opencrvs-core (see
 * boards/hotfix.ts and hotfix/). FACTORY_HOTFIX_LINES, such as `2.0.x,2.1.x`,
 * turns it on. At start the factory checks the lines and their branches. When
 * the check fails, it logs an error and does not start the hotfix board.
 *
 * The security mode (hotfix/security.ts) is on by default. It takes the
 * hotfix issues of opencrvs/security and keeps their fixes in
 * opencrvs/opencrvs-embargo until a person moves the card to Disclose. When
 * its check fails, only the security mode is off.
 */
const hotfixConfig = parseHotfixConfig(process.env);
let hotfixReady = false;
let hotfixSecurity: SecuritySites | null = null;

/**
 * How the hotfix cards move when their pull requests merge or close: the
 * GitHub rules (hotfix/rules.ts) and the sweep that is their backstop
 * (hotfix/sweep.ts) use the same options.
 */
const hotfixRules: HotfixRulesOptions | null = hotfixConfig
  ? {
      boardKey: HOTFIX_BOARD_KEY,
      phases: HOTFIX_PHASES,
      issueOf: item => issueRefOf(item?.url, hotfixConfig, hotfixSecurity?.config),
      status: issue =>
        issue.security && hotfixSecurity
          ? readSecurityStatus(hotfixConfig, hotfixGithub!, hotfixSecurity, issue.number)
          : readHotfixStatus(hotfixConfig, hotfixGithub!, issue.number),
      enabled: () => hotfixReady,
    }
  : null;

const github = new GithubIntegration({
  appId: requiredEnv('GITHUB_APP_ID'),
  privateKey: requiredEnv('GITHUB_APP_PRIVATE_KEY'),
  clientId: requiredEnv('GITHUB_APP_CLIENT_ID'),
  clientSecret: requiredEnv('GITHUB_APP_CLIENT_SECRET'),
  slug: githubAppSlug,
  webhookSecret: requiredEnv('GITHUB_APP_WEBHOOK_SECRET'),
  // A hotfix card has an original pull request and forward-merge pull
  // requests, and a security card also the public pull requests of its
  // disclosure. These rules move it when they merge or close (see
  // hotfix/rules.ts). A release card has its release pull request: the rules
  // attach it to the card and move the card when it merges or closes (see
  // release/rules.ts). The pull request of a Trivy card attaches to the card,
  // although its issue is in opencrvs/security (see trivy/rules.ts). The cards
  // of the other boards keep Factory's rules.
  rules: releaseGithubRules(
    {
      boardKey: RELEASE_BOARD_KEY,
      phases: { waitingForReview: RELEASE_PHASES.waitingForReview, waitingForGo: RELEASE_PHASES.waitingForGo, needsPerson: RELEASE_PHASES.needsPerson },
    },
    trivyGithubRules({ boardKey: AUTOMATIONS_BOARD_KEY, codeRepository: 'opencrvs/opencrvs-core' }, hotfixRules ? hotfixGithubRules(hotfixRules) : {}),
  ),
});

const hotfixGithub: HotfixGithub | null = hotfixConfig ? githubAppHotfix(github, hotfixConfig.repository, factoryAppLogin) : null;
if (hotfixConfig && hotfixGithub) {
  const problems = await checkHotfixConfig(hotfixConfig, branch => hotfixGithub.branchExists(branch));
  hotfixReady = problems.length === 0;
  if (hotfixReady) console.info(`[hotfix] The hotfix board is on for ${hotfixConfig.supportedLines.join(', ')} and ${hotfixConfig.finalTarget}.`);
  else console.error(`[hotfix] The hotfix board does not start, because FACTORY_HOTFIX_LINES is not correct:\n- ${problems.join('\n- ')}`);
  if (hotfixReady && hotfixConfig.security) hotfixSecurity = await startSecurityMode(hotfixConfig, hotfixConfig.security);
}

/**
 * Checks the security mode and makes its GitHub clients. Returns null, and
 * logs why, when the factory cannot read the security repository or the
 * embargo repository does not have the branches of the lines.
 */
async function startSecurityMode(config: HotfixConfig, security: SecurityConfig): Promise<SecuritySites | null> {
  const client = (repository: RepositoryRef) => githubAppHotfix(github, repository, factoryAppLogin);
  const { problems, warnings, patchRepositories } = await checkSecurityConfig(config, security, {
    branchExists: (repository, branch) => client(repository).branchExists(branch),
    canRead: repository => client(repository).canRead(),
  });
  for (const warning of warnings) console.warn(`[hotfix] ${warning}`);
  if (problems.length > 0) {
    console.error(`[hotfix] The security mode of the hotfix board does not start:\n- ${problems.join('\n- ')}`);
    return null;
  }
  const patches = new Map(patchRepositories.map(repository => [repositoryName(repository).toLowerCase(), client(repository)] as const));
  const patchNames = patchRepositories.map(repositoryName).join(', ') || 'none';
  console.info(`[hotfix] The security mode is on: the issues of ${repositoryName(security.issues)} are fixed in ${repositoryName(security.embargo)} until the disclosure. Patch repositories: ${patchNames}.`);
  return {
    config: { ...security, patchRepositories },
    issues: client(security.issues),
    embargo: client(security.embargo),
    patch: name => patches.get(name.toLowerCase()) ?? null,
  };
}

/** The configuration of the hotfix board as it runs: the security mode only when its check passed. */
function runningHotfixConfig(config: HotfixConfig): HotfixConfig {
  return { ...config, security: hotfixSecurity?.config ?? null };
}

/**
 * The hotfix tools for the agents, and the sweep that moves the cards that no
 * event of GitHub moved: only when the configuration is correct.
 */
function hotfixIntegrations(): FactoryIntegration[] {
  if (!hotfixConfig || !hotfixGithub || !hotfixReady || !hotfixRules) return [];
  return [
    new HotfixSweepIntegration(hotfixRules),
    new HotfixIntegration({
      config: runningHotfixConfig(hotfixConfig),
      github: hotfixGithub,
      docs: githubAppDocs(github, hotfixConfig.documentationRepository),
      security: hotfixSecurity,
      boardKey: HOTFIX_BOARD_KEY,
      phases: HOTFIX_PHASES,
      cardOf: factoryCardOf(() => storage.getDomain<WorkItemsStorage>('work-items')),
    }),
  ];
}

/**
 * The automated inputs, such as the flaky E2E input, file each problem that
 * they find with this tool (see findings/file-finding.ts). The issues go to
 * FACTORY_FINDINGS_REPOSITORY, and also on FACTORY_ISSUE_PROJECT when it is
 * set. The findings table is in the factory database.
 */
const findingStore = new PgFindingStore({ connectionString: databaseUrl });
await findingStore.migrate();

/** The questions that agents asked in Slack, so that a worker can send the replies to the sessions that asked. */
const slackQuestionStore = optionalEnv('SLACK_BOT_TOKEN') && optionalEnv('SLACK_QUESTIONS_CHANNEL_ID') ? new PgQuestionStore({ connectionString: databaseUrl }) : undefined;
await slackQuestionStore?.migrate();
const findingsRepository = parseRepositoryRef(process.env.FACTORY_FINDINGS_REPOSITORY, { owner: 'opencrvs', repo: 'opencrvs-core' });
const fileFinding = createFileFindingTool({
  store: findingStore,
  github: githubAppFindings(github, findingsRepository, parseProjectRef(process.env.FACTORY_ISSUE_PROJECT)),
  // 0 stops new issues. Comments on open issues continue.
  dailyLimit: countEnv('FACTORY_FINDINGS_DAILY_LIMIT', DEFAULT_DAILY_LIMIT),
});

/**
 * The flaky-e2e input (see flaky-e2e/). Each day at FLAKY_E2E_RUN_HOUR (UTC)
 * it reads the retries.json files of the E2E runs of opencrvs-core, keeps
 * their history, and files each test with FLAKY_E2E_THRESHOLD or more flaky
 * runs in FLAKY_E2E_WINDOW_DAYS days through fileFinding. FLAKY_E2E_DRY_RUN
 * is true until Riku turns it off. FACTORY_INPUTS_OFF can turn it off.
 */
const flakyE2EStore = new PgFlakyE2EStore({ connectionString: databaseUrl });
await flakyE2EStore.migrate();
const flakyE2ESettings = parseFlakyE2ESettings(process.env);
const inputsOff = parseInputsOff(process.env.FACTORY_INPUTS_OFF);
const flakyE2E = createFlakyE2EWorkflow({
  github: githubAppFlakyE2E(github, findingsRepository),
  history: flakyE2EStore,
  findings: findingStore,
  fileFinding,
  settings: flakyE2ESettings,
});
console.info(
  `[flaky-e2e] The input runs each day at ${String(flakyE2ESettings.runHourUtc).padStart(2, '0')}:00 UTC${flakyE2ESettings.dryRun ? ', in dry run' : ''}` +
    `${inputsOff.has('all') || inputsOff.has(FLAKY_E2E_SOURCE) ? ', but FACTORY_INPUTS_OFF turns it off' : ''}.`,
);

/**
 * The Renovate board (see boards/renovate.ts and renovate/). An agent gives a
 * verdict on a security pull request of Renovate. The worker then closes the
 * pull request, or asks a person in SLACK_QUESTIONS_CHANNEL_ID to merge it. It
 * never merges. With `renovate` or `all` in FACTORY_INPUTS_OFF, the worker only
 * logs what it would do.
 */
const prescreenStore = new PgPrescreenStore({ connectionString: databaseUrl });
await prescreenStore.migrate();

function renovateSlack(): ((text: string) => Promise<unknown>) | null {
  const botToken = optionalEnv('SLACK_BOT_TOKEN');
  const channel = optionalEnv('SLACK_QUESTIONS_CHANNEL_ID');
  if (!botToken || !channel) return null;
  const slack = createSlackClient({ botToken });
  return text => slack.postMessage({ channel, text });
}

function renovateIntegrations(): FactoryIntegration[] {
  const shared = { config: RENOVATE_CONFIG, github: githubAppRenovate(github, RENOVATE_CONFIG.repository), store: prescreenStore, boardKey: RENOVATE_BOARD_KEY };
  return [
    new RenovateIntegration({
      ...shared,
      npm: npmLookup(),
      prescreenPhase: WORKER_PHASES.prescreen,
      cardOf: pullRequestCardOf(() => storage.getDomain<WorkItemsStorage>('work-items')),
    }),
    new RenovateWorkerIntegration({
      ...shared,
      writes: githubAppRenovateWrites(github, RENOVATE_CONFIG.repository),
      postInSlack: renovateSlack(),
      startLabel: START_LABEL,
      dryRun: inputsOff.has('all') || inputsOff.has(RENOVATE_BOARD_KEY),
    }),
  ];
}

/**
 * With FACTORY_E2E_RUNS_NAMESPACE, the agents get tools to run an E2E test
 * many times in a test pod, and to read the pods and the logs of the E2E
 * environment (see e2e-pods/). The factory must run in Kubernetes, and its
 * service account needs the rights of agent-pods.yaml in
 * opencrvs-testland-infrastructure. Without the variable, there are no tools.
 */
function e2ePodsIntegrations(): FactoryIntegration[] {
  const config = parseE2EPodsConfig(process.env);
  if (!config) return [];
  console.info(`[e2e-pods] The agents can run E2E tests in ${config.runsNamespace} against ${config.domain}, and read ${config.readNamespaces.join(', ') || 'no namespace'}.`);
  return [new E2EPodsIntegration({ config, kube: inClusterKube(), github: githubAppE2EPods(github, config) })];
}

/**
 * With FACTORY_ISSUE_PROJECT, such as `opencrvs/4`, a worker moves the GitHub
 * issue of Factory work forward on that project: when the card enters the
 * build phase, when the Factory pull request is ready for review, and when
 * it merges (see issue-status.ts). Without it, Factory does not change the
 * status of an issue. The security mode adds its own worker for the Security
 * project.
 */
function issueStatusIntegrations(): FactoryIntegration[] {
  return [...coreIssueStatusIntegrations(), ...securityIssueStatusIntegrations()];
}

function coreIssueStatusIntegrations(): FactoryIntegration[] {
  const project = parseProjectRef(process.env.FACTORY_ISSUE_PROJECT);
  if (!project) return [];
  return [
    new IssueStatusIntegration({
      github: githubAppIssueStatus(github, project, githubAppSlug),
      // The options of the Status field on the "OpenCRVS Core" project. `execute` is the stage id of the Building phase.
      steps: { stages: { execute: 'In Development' }, pullRequests: { inReview: 'In Code Review', merged: 'Ready for release' } },
    }),
  ];
}

/**
 * In the security mode, a second worker moves the security issues forward on
 * the Security project (FACTORY_HOTFIX_SECURITY_PROJECT, default opencrvs/17)
 * as their cards move on the hotfix board (see hotfix/project-status.ts).
 */
function securityIssueStatusIntegrations(): FactoryIntegration[] {
  if (!hotfixSecurity) return [];
  const project = parseSecurityProject(process.env);
  if (!project) return [];
  console.info(`[hotfix] The security issues move forward on project ${project.owner}/${project.number} as their cards move.`);
  return [
    new IssueStatusIntegration({
      name: 'security-issue-status',
      github: githubAppIssueStatus(github, project, githubAppSlug),
      steps: securityStatusSteps(hotfixSecurity.config),
    }),
  ];
}

/** WorkOS user id to GitHub login, for the review requests and the assignees of pull requests. */
const githubLogins = parseGithubLogins(process.env.FACTORY_GITHUB_LOGINS);

export const factory = new MastraFactory({
  configVersion: 'factory-self-hosted-v1',
  // Reads WORKOS_API_KEY, WORKOS_CLIENT_ID, and WORKOS_REDIRECT_URI. The redirect defaults to <publicUrl>/auth/callback.
  // Without a fixed cookie password every restart signs everyone out.
  // PatchedMastraAuthWorkos logs a failed sign-in (see workos-auth.ts).
  auth: new PatchedMastraAuthWorkos({
    fetchMemberships: true,
    session: { cookiePassword: requiredEnv('WORKOS_COOKIE_PASSWORD') },
  }),
  // Encrypts stored model-provider keys and integration secrets at rest.
  secretEncryption: createFactorySecretEncryption({
    primary: { id: 'v1', key: Buffer.from(requiredEnv('FACTORY_CREDENTIAL_ENCRYPTION_KEY'), 'base64') },
  }),
  storage,
  vector: new PgVector({ id: 'factory-vectors', connectionString: databaseUrl }),
  integrations: [
    github,
    ...slackIntegrations(),
    // The build agent asks the person who approved the work to review the pull request (see approver-review.ts).
    new ApproverReviewIntegration({
      cards: () => storage.getDomain<WorkItemsStorage>('work-items'),
      audit: () => storage.getDomain<AuditStorage>('audit'),
      github: githubAppReviewer(github),
      githubLogins,
      workosApiKey: requiredEnv('WORKOS_API_KEY'),
      // claude-review picks the reviewers of the pull requests of automated cards.
      isAutomated: workItem => isAutomatedWorkItem(workItem, factoryAppLogin),
    }),
    // Each pull request that an agent opens, on every board, gets a person as
    // its assignee: the last person who moved the card or approved a run, else
    // the person who added the label that brought it into intake (see
    // pull-request-assignee.ts). A card that an automated input started and no
    // person moved gets no assignee.
    new PullRequestAssigneeIntegration({
      cards: () => storage.getDomain<WorkItemsStorage>('work-items'),
      audit: () => storage.getDomain<AuditStorage>('audit'),
      github: githubAppPullRequestAssignee(github),
      githubLogins,
      workosApiKey: requiredEnv('WORKOS_API_KEY'),
      isAutomated: workItem => isAutomatedWorkItem(workItem, factoryAppLogin),
    }),
    ...issueStatusIntegrations(),
    // Holds the cards of the automated inputs in Intake of the Automations
    // board while an input has FACTORY_INPUT_MAX_ACTIVE active cards: in a
    // working stage, or with an open pull request (see input-gate.ts).
    // FACTORY_INPUTS_OFF names the inputs that are off, such as `flaky-e2e`, or `all`.
    new InputGateIntegration({
      github: githubAppLabels(github),
      boardKey: AUTOMATIONS_BOARD_KEY,
      appLogin: factoryAppLogin,
      // The findings table knows the input of each issue that fileFinding filed.
      sources: async issues => {
        const ofRepository = issues.filter(issue => `${issue.owner}/${issue.repo}`.toLowerCase() === `${findingsRepository.owner}/${findingsRepository.repo}`.toLowerCase());
        const byNumber = await findingStore.sourcesOfIssues(ofRepository.map(issue => issue.number));
        return new Map(ofRepository.flatMap(issue => (byNumber.has(issue.number) ? [[`${issue.owner}/${issue.repo}#${issue.number}`, byNumber.get(issue.number)!]] : [])));
      },
      startLabel: START_LABEL,
      maxActive: countEnv('FACTORY_INPUT_MAX_ACTIVE', 1, 1),
      off: inputsOff,
    }),
    // Starts the flaky-e2e workflow once a day.
    new DailyInputIntegration({
      input: FLAKY_E2E_SOURCE,
      run: async () => {
        const result = await (await flakyE2E.createRun()).start({ inputData: {} });
        return result.status === 'success' ? { ok: true, summary: result.result } : { ok: false, error: `The workflow run ended with the status ${result.status}.` };
      },
      schedule: flakyE2EStore,
      runHourUtc: flakyE2ESettings.runHourUtc,
      off: inputsOff,
    }),
    // Gives each open Factory pull request in opencrvs-core the label
    // review:proof, review:marked or review:full, and the commit status
    // "Review level" when the GitHub App may write statuses (see review-level/).
    new ReviewLevelIntegration({
      github: githubAppReviewLevel(github, { owner: 'opencrvs', repo: 'opencrvs-core' }),
      appLogin: factoryAppLogin,
      map: CORE_RISK_MAP,
      sections: REQUIRED_SECTIONS,
    }),
    // The agent tools of the hotfix board: check an issue, read the status
    // of its pull requests, skip a target, and release a line (see hotfix/).
    ...hotfixIntegrations(),
    // The agent tools of the release board: read the scope of a release,
    // prepare the release pull request, publish the toolkit, and release a
    // version in opencrvs-core and opencrvs/infrastructure, which also closes
    // the tickets and the milestone of the version (see release/).
    new ReleaseIntegration({
      config: RELEASE_CONFIG,
      github: githubAppRelease(github, RELEASE_CONFIG.repository, factoryAppLogin),
      docs: githubAppDocs(github, RELEASE_CONFIG.documentationRepository),
      npm: npmRegistry(),
      infrastructure: githubAppRelease(github, RELEASE_CONFIG.infrastructure, factoryAppLogin),
      boardKey: RELEASE_BOARD_KEY,
      phases: { release: RELEASE_PHASES.release, releasePullRequest: RELEASE_PHASES.releasePullRequest },
      cardOf: factoryCardOf(() => storage.getDomain<WorkItemsStorage>('work-items')),
    }),
    // The agent tools of the Renovate board, and its worker (see renovate/).
    ...renovateIntegrations(),
    // Test pods and read access to the E2E environment for the agents (see e2e-pods/).
    ...e2ePodsIntegrations(),
    // Each pull request that an agent opens gets "🔒 Keep e2e". With this
    // label, the opencrvs-core CI keeps the e2e environment of the pull request
    // after the tests, so the reviewer can try the change (see
    // pull-request-labels.ts).
    new PullRequestLabelsIntegration({ labels: ['🔒 Keep e2e'], github: githubAppPullRequestLabels(github) }),
    // Each pull request that an agent opens into a branch without
    // claude-review.yml, such as a release line, gets the comment
    // "@claude review", which starts the workflow from the default branch
    // (see claude-review-request.ts).
    new ClaudeReviewRequestIntegration({ github: githubAppClaudeReviewRequest(github) }),
  ],
  // Runs agent commands on this machine as the server user, under
  // ~/.mastracode/web/sandboxes.
  sandbox: localSandbox(),
  // The agents run in the same container as the server, and each run can
  // install and build the repository. Factory defaults to 10 automated runs
  // and 2 more slots for replies from people, which is too much for one
  // server. Some runs continue outside these slots, so they limit the load
  // but do not set a hard maximum.
  dispatcher: {
    // Factory reads 0 as "use the default of 10", so the minimum is 1.
    maxInFlight: countEnv('MASTRACODE_DISPATCH_MAX_IN_FLIGHT', 2, 1),
    maxInteractiveInFlight: countEnv('MASTRACODE_DISPATCH_MAX_INTERACTIVE_IN_FLIGHT', 1),
  },
  publicUrl: process.env.MASTRACODE_PUBLIC_URL,
  // Signs OAuth `state` for integration connect flows; stable across restarts.
  stateSecret: requiredEnv('GITHUB_APP_WEBHOOK_SECRET'),
});

const preparedArgs = await factory.prepare();

// The Main board for the issues of people, the Automations board for the
// issues of the automated inputs, the Release board for the releases of
// opencrvs-core, the Renovate board for the security pull requests of
// Renovate, and the Hotfix board when its configuration is correct (see
// boards/). Each start writes them into every project, so edits to them in the
// Factory UI are lost at the next start. Factory refuses a board that removes a
// phase while a card is in it. Then the project keeps its stored board, and the
// server still starts.
const boards = [mainBoard(), automationsBoard(), releaseBoard(RELEASE_CONFIG), renovateBoard(), ...(hotfixConfig && hotfixReady ? [hotfixBoard(runningHotfixConfig(hotfixConfig))] : [])];
for (const board of boards) {
  try {
    await factory.upsertBoard(board, { projects: 'all' });
  } catch (error) {
    console.error(`[boards] Factory refused the board "${board.key}", so each project keeps its stored board: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Construct the server-owned Mastra HERE so the `new Mastra(...)` literal lives
// in the entry file (see module docs). `prepare()` returns the constructor args
// carrying the controller (via `agentControllers`), storage, and the assembled
// `server` config (middleware + apiRoutes + cors). Keep the worker-relevant
// properties explicit so deploy builds can statically detect the worker topology.
export const mastra = new Mastra({
  ...preparedArgs,
  storage: preparedArgs.storage,
  pubsub: preparedArgs.pubsub,
  workers: preparedArgs.workers,
  workflows: { ...preparedArgs.workflows, flakyE2E },
  tools: { ...preparedArgs.tools, fileFinding },
});

await factory.finalize();
