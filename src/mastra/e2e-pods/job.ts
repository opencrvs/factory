import type { V1Job } from '@kubernetes/client-node';

/** The settings of the E2E pod tools. parseE2EPodsConfig() reads them from the environment. */
export interface E2EPodsConfig {
  /** The namespace where the factory starts its test pods. */
  runsNamespace: string;
  /** The namespaces where the agents can read the pods and their logs. */
  readNamespaces: string[];
  /** The domain of the E2E environment that the tests use, such as `e2e.opencrvs.dev`. */
  domain: string;
  /** The image of the test pod. It has Node.js, Chromium and its system libraries. */
  image: string;
  /** The repository of the tests. */
  repository: { owner: string; repo: string };
  /** The repository and the workflow of the E2E runs of CI, which use the same environment. */
  ciWorkflow: { owner: string; repo: string; workflow: string };
}

export const DEFAULT_IMAGE = 'mcr.microsoft.com/playwright:v1.61.1-noble';
export const MAX_REPEAT_EACH = 50;
/** The test pods that can run at the same time. */
export const MAX_ACTIVE_JOBS = 1;

/** The labels of each test pod, so that the tools find only their own jobs. */
export const JOB_LABELS = { 'app.kubernetes.io/managed-by': 'opencrvs-factory', 'opencrvs.org/factory-job': 'e2e-test' } as const;
export const JOB_SELECTOR = Object.entries(JOB_LABELS)
  .map(([key, value]) => `${key}=${value}`)
  .join(',');

const NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * Reads the settings. Returns null when FACTORY_E2E_RUNS_NAMESPACE is not
 * set: then the factory has no E2E pod tools.
 */
export function parseE2EPodsConfig(env: Record<string, string | undefined>): E2EPodsConfig | null {
  const runsNamespace = env.FACTORY_E2E_RUNS_NAMESPACE?.trim();
  if (!runsNamespace) return null;
  const readNamespaces = (env.FACTORY_E2E_READ_NAMESPACES ?? '')
    .split(',')
    .map(name => name.trim())
    .filter(Boolean);
  const domain = env.FACTORY_E2E_DOMAIN?.trim();
  for (const name of [runsNamespace, ...readNamespaces]) {
    if (!NAMESPACE.test(name)) throw new Error(`"${name}" in FACTORY_E2E_RUNS_NAMESPACE or FACTORY_E2E_READ_NAMESPACES is not a namespace name.`);
  }
  if (!domain || !/^[a-z0-9.-]+$/.test(domain)) throw new Error('FACTORY_E2E_DOMAIN must be the domain of the E2E environment, such as e2e.opencrvs.dev.');
  return {
    runsNamespace,
    readNamespaces,
    domain,
    image: env.FACTORY_E2E_IMAGE?.trim() || DEFAULT_IMAGE,
    repository: { owner: 'opencrvs', repo: 'opencrvs-core' },
    ciWorkflow: { owner: 'opencrvs', repo: 'opencrvs-testland-infrastructure', workflow: 'deploy-and-e2e.yml' },
  };
}

/** What an agent asks for. */
export interface TestRequest {
  /** A commit of the tests. */
  commit: string;
  /** The spec file from packages/testland, such as `e2e/testcases/form-state/form-state.spec.ts`. */
  file: string;
  /** The title of the test, or a part of it. The pod runs the tests whose title has it. */
  testName: string;
  repeatEach: number;
}

const SPEC_FILE = /^e2e\/testcases\/[A-Za-z0-9._/-]+\.spec\.ts$/;

/** Returns why the request is not valid, or null. */
export function invalidRequest(request: TestRequest): string | null {
  if (!/^[0-9a-f]{40}$/.test(request.commit)) return 'The commit must be a full commit SHA.';
  if (!SPEC_FILE.test(request.file) || request.file.split('/').includes('..')) {
    return 'The file must be a spec file under packages/testland/e2e/testcases, from packages/testland, such as e2e/testcases/form-state/form-state.spec.ts.';
  }
  if (!request.testName.trim() || request.testName.length > 300 || /[\r\n]/.test(request.testName)) return 'The test name must be one line of 1 to 300 characters.';
  if (!Number.isInteger(request.repeatEach) || request.repeatEach < 1 || request.repeatEach > MAX_REPEAT_EACH) {
    return `Repeat each must be a whole number from 1 to ${MAX_REPEAT_EACH}.`;
  }
  return null;
}

/** The folders of opencrvs-core that the E2E tests need. The CI job checks out the same folders (deploy-and-e2e.yml). */
const CORE_FOLDERS = ['development-environment', 'patches', 'packages/testland', 'packages/toolkit', 'packages/commons', 'packages/events'];

/**
 * The script of the test pod. It does what the E2E job of CI does, for one
 * spec file and one test name. The values of the request come only from the
 * environment of the container, never from the text of the script.
 */
export const TEST_SCRIPT = String.raw`set -euo pipefail
cd /work
mkdir -p "$HOME"
echo "Download $E2E_REPOSITORY at $E2E_COMMIT"
node -e 'fetch("https://codeload.github.com/" + process.env.E2E_REPOSITORY + "/tar.gz/" + process.env.E2E_COMMIT).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); }).then(b => require("fs").writeFileSync("core.tgz", Buffer.from(b)))'
mkdir core
tar -xzf core.tgz -C core --strip-components=1 --no-same-owner
rm core.tgz
cd core
# Keep only the folders that the CI job checks out, so that the install is the same.
for dir in packages/*; do
  case " $E2E_CORE_FOLDERS " in *" $dir "*) ;; *) rm -rf "$dir" ;; esac
done
# Use the Node.js of .nvmrc, as the CI job does. The image has another
# version, and node-fetch 2 of the tests fails on Node.js 24 with
# "Premature close" when the E2E environment sends a gzip response.
NODE_VERSION="$(tr -d 'v \n' < .nvmrc)"
case "$(uname -m)" in x86_64) NODE_ARCH=x64 ;; aarch64) NODE_ARCH=arm64 ;; *) echo "Unknown machine $(uname -m)"; exit 1 ;; esac
NODE_DIST="node-v$NODE_VERSION-linux-$NODE_ARCH"
echo "Use Node.js $NODE_VERSION from .nvmrc"
node -e 'const [version, file] = process.argv.slice(1); const base = "https://nodejs.org/dist/v" + version + "/"; Promise.all(["SHASUMS256.txt", file].map(name => fetch(base + name).then(r => { if (!r.ok) throw new Error(name + ": HTTP " + r.status); return r.arrayBuffer(); }).then(b => require("fs").writeFileSync("/work/" + name, Buffer.from(b)))))' "$NODE_VERSION" "$NODE_DIST.tar.gz"
(cd /work && grep " $NODE_DIST.tar.gz\$" SHASUMS256.txt | sha256sum -c -)
mkdir -p /work/node
tar -xzf "/work/$NODE_DIST.tar.gz" -C /work/node --strip-components=1 --no-same-owner
export PATH="/work/node/bin:$PATH"
node --version
PNPM="$(node -p 'require("./package.json").packageManager')"
echo "Install with $PNPM"
npx --yes "$PNPM" install --frozen-lockfile
npx --yes "$PNPM" --dir packages/toolkit build:all
cd packages/testland
# The E2E environment uses certificates of the Let's Encrypt staging CA, as in the CI job.
node -e 'fetch("https://letsencrypt.org/certs/staging/letsencrypt-stg-root-x1.pem").then(r => r.text()).then(t => require("fs").writeFileSync(process.argv[1], t))' /work/letsencrypt-stg-root-x1.pem
export NODE_EXTRA_CA_CERTS=/work/letsencrypt-stg-root-x1.pem
npx playwright install chromium
echo "Run $E2E_FILE, test name $E2E_TEST_NAME, $E2E_REPEAT_EACH times, with no retries"
set +e
npx playwright test "$E2E_FILE" --grep "$E2E_GREP" --repeat-each="$E2E_REPEAT_EACH" --retries=0 --reporter=list
code=$?
echo "E2E_EXIT_CODE=$code"
exit $code
`;

/** The test pod runs at most this long. A test has a timeout of 3 minutes, so 50 runs can need more than 2 hours. */
const DEADLINE_SECONDS = 3 * 60 * 60;
/** Kubernetes deletes the job and its logs one day after it ends. */
const KEEP_SECONDS = 24 * 60 * 60;

/** The Kubernetes Job of a test pod. */
export function testJob(config: E2EPodsConfig, request: TestRequest, origin: string): V1Job {
  const labels = { ...JOB_LABELS };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      generateName: 'e2e-test-',
      namespace: config.runsNamespace,
      labels,
      annotations: {
        'opencrvs.org/commit': request.commit,
        'opencrvs.org/file': request.file,
        'opencrvs.org/test-name': request.testName,
        'opencrvs.org/repeat-each': String(request.repeatEach),
        'opencrvs.org/started-by': origin,
      },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: DEADLINE_SECONDS,
      ttlSecondsAfterFinished: KEEP_SECONDS,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          // Traefik takes the ports 80 and 443 of its node as host ports. A pod
          // on that node cannot reach the public address of its own node, so
          // the test pod runs on another node.
          affinity: {
            podAntiAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: [
                {
                  labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } },
                  namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } },
                  topologyKey: 'kubernetes.io/hostname',
                },
              ],
            },
          },
          enableServiceLinks: false,
          securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
          containers: [
            {
              name: 'test',
              image: config.image,
              command: ['bash', '-c', TEST_SCRIPT],
              env: [
                { name: 'E2E_REPOSITORY', value: `${config.repository.owner}/${config.repository.repo}` },
                { name: 'E2E_COMMIT', value: request.commit },
                { name: 'E2E_CORE_FOLDERS', value: CORE_FOLDERS.join(' ') },
                { name: 'E2E_FILE', value: request.file },
                { name: 'E2E_TEST_NAME', value: request.testName },
                { name: 'E2E_GREP', value: escapeRegExp(request.testName) },
                { name: 'E2E_REPEAT_EACH', value: String(request.repeatEach) },
                // The same settings as the E2E job of CI. CI makes Playwright use one worker and accept the staging certificates.
                { name: 'CI', value: 'true' },
                { name: 'DOMAIN', value: config.domain },
                { name: 'DASHBOARD_E2E', value: 'true' },
                { name: 'NODE_OPTIONS', value: '--dns-result-order=ipv4first' },
                { name: 'HOME', value: '/work/home' },
              ],
              resources: {
                requests: { cpu: '1', memory: '2Gi', 'ephemeral-storage': '5Gi' },
                limits: { cpu: '2', memory: '4Gi', 'ephemeral-storage': '10Gi' },
              },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
              volumeMounts: [{ name: 'work', mountPath: '/work' }],
            },
          ],
          volumes: [{ name: 'work', emptyDir: { sizeLimit: '10Gi' } }],
        },
      },
    },
  };
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The counts that the list reporter of Playwright prints at the end, such as "3 failed" and "27 passed (14.2m)". */
export function playwrightCounts(log: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [, count, what] of log.matchAll(/^\s+(\d+) (passed|failed|flaky|skipped|did not run|interrupted)\b/gm)) counts[what!] = Number(count);
  return counts;
}
