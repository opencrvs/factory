import { readFileSync } from 'node:fs';
import { request } from 'node:https';

/** The parts of the Kubernetes API that the E2E pod tools use. inClusterKube() calls the API server of the cluster. */
export interface KubeApi {
  createJob(namespace: string, job: unknown): Promise<{ name: string }>;
  listJobs(namespace: string, labelSelector: string): Promise<KubeJob[]>;
  getJob(namespace: string, name: string): Promise<KubeJob | null>;
  listPods(namespace: string, labelSelector?: string): Promise<KubePod[]>;
  podLog(namespace: string, pod: string, options: { container?: string; tailLines: number; sinceSeconds?: number }): Promise<string>;
}

export interface KubeJob {
  name: string;
  createdAt: Date;
  annotations: Record<string, string>;
  active: number;
  succeeded: number;
  failed: number;
  completedAt: Date | null;
  /** The reason of the condition Failed, such as DeadlineExceeded. */
  failedReason: string | null;
}

export interface KubePod {
  name: string;
  phase: string;
  createdAt: Date;
  nodeName: string | null;
  containers: Array<{ name: string; ready: boolean; restarts: number; state: string }>;
}

const SERVICE_ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';

/** An error of the Kubernetes API, with its HTTP status. */
export class KubeError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Calls the API server of the cluster with the token of the service account
 * of the pod. Kubernetes renews the token file, so each call reads it again.
 */
export function inClusterKube(env: Record<string, string | undefined> = process.env): KubeApi {
  const host = env.KUBERNETES_SERVICE_HOST;
  const port = env.KUBERNETES_SERVICE_PORT ?? '443';
  if (!host) throw new Error('KUBERNETES_SERVICE_HOST is not set, so the factory does not run in Kubernetes.');
  const ca = readFileSync(`${SERVICE_ACCOUNT}/ca.crt`);

  function call(method: string, path: string, body?: unknown, accept = 'application/json'): Promise<string> {
    const token = readFileSync(`${SERVICE_ACCOUNT}/token`, 'utf8').trim();
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host,
          port: Number(port),
          path,
          method,
          ca,
          timeout: 30_000,
          headers: { authorization: `Bearer ${token}`, accept, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
        },
        response => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', chunk => (text += chunk));
          response.on('end', () => {
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) resolve(text);
            else reject(new KubeError(`The Kubernetes API answered ${status} to ${method} ${path}: ${apiMessage(text)}`, status));
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`The Kubernetes API did not answer ${method} ${path} in 30 seconds.`)));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
  const json = async <T>(method: string, path: string, body?: unknown) => JSON.parse(await call(method, path, body)) as T;

  return {
    async createJob(namespace, job) {
      const created = await json<RawJob>('POST', `/apis/batch/v1/namespaces/${enc(namespace)}/jobs`, job);
      return { name: created.metadata.name };
    },
    async listJobs(namespace, labelSelector) {
      const list = await json<{ items: RawJob[] }>('GET', `/apis/batch/v1/namespaces/${enc(namespace)}/jobs?labelSelector=${enc(labelSelector)}`);
      return list.items.map(toJob);
    },
    async getJob(namespace, name) {
      try {
        return toJob(await json<RawJob>('GET', `/apis/batch/v1/namespaces/${enc(namespace)}/jobs/${enc(name)}`));
      } catch (error) {
        if (error instanceof KubeError && error.status === 404) return null;
        throw error;
      }
    },
    async listPods(namespace, labelSelector) {
      const query = labelSelector ? `?labelSelector=${enc(labelSelector)}` : '';
      const list = await json<{ items: RawPod[] }>('GET', `/api/v1/namespaces/${enc(namespace)}/pods${query}`);
      return list.items.map(toPod);
    },
    async podLog(namespace, pod, options) {
      const query = new URLSearchParams({ tailLines: String(options.tailLines) });
      if (options.container) query.set('container', options.container);
      if (options.sinceSeconds) query.set('sinceSeconds', String(options.sinceSeconds));
      return call('GET', `/api/v1/namespaces/${enc(namespace)}/pods/${enc(pod)}/log?${query}`, undefined, 'text/plain');
    },
  };
}

interface RawJob {
  metadata: { name: string; creationTimestamp: string; annotations?: Record<string, string> };
  status?: {
    active?: number;
    succeeded?: number;
    failed?: number;
    completionTime?: string;
    conditions?: Array<{ type: string; status: string; reason?: string; lastTransitionTime?: string }>;
  };
}

interface RawPod {
  metadata: { name: string; creationTimestamp: string };
  spec?: { nodeName?: string };
  status?: {
    phase?: string;
    containerStatuses?: Array<{ name: string; ready: boolean; restartCount: number; state?: Record<string, { reason?: string } | undefined> }>;
  };
}

export function toJob(raw: RawJob): KubeJob {
  const failed = raw.status?.conditions?.find(condition => condition.type === 'Failed' && condition.status === 'True');
  const done = raw.status?.completionTime ?? failed?.lastTransitionTime;
  return {
    name: raw.metadata.name,
    createdAt: new Date(raw.metadata.creationTimestamp),
    annotations: raw.metadata.annotations ?? {},
    active: raw.status?.active ?? 0,
    succeeded: raw.status?.succeeded ?? 0,
    failed: raw.status?.failed ?? 0,
    completedAt: done ? new Date(done) : null,
    failedReason: failed?.reason ?? null,
  };
}

export function toPod(raw: RawPod): KubePod {
  return {
    name: raw.metadata.name,
    phase: raw.status?.phase ?? 'Unknown',
    createdAt: new Date(raw.metadata.creationTimestamp),
    nodeName: raw.spec?.nodeName ?? null,
    containers: (raw.status?.containerStatuses ?? []).map(status => {
      const [state, detail] = Object.entries(status.state ?? {})[0] ?? ['unknown', undefined];
      return { name: status.name, ready: status.ready, restarts: status.restartCount, state: detail?.reason ? `${state}: ${detail.reason}` : state };
    }),
  };
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function apiMessage(text: string): string {
  try {
    return (JSON.parse(text) as { message?: string }).message ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}
