import { ApiException, BatchV1Api, CoreV1Api, KubeConfig, type V1Job, type V1Pod } from '@kubernetes/client-node';

/** The parts of the Kubernetes API that the E2E pod tools use. inClusterKube() calls the API server of the cluster. */
export interface KubeApi {
  createJob(namespace: string, job: V1Job): Promise<{ name: string }>;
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

/**
 * The official Kubernetes client, with the service account of the pod
 * (KubeConfig.loadFromCluster). It reads the token file again when
 * Kubernetes renews it.
 */
export function inClusterKube(): KubeApi {
  const config = new KubeConfig();
  config.loadFromCluster();
  return kubeFromConfig(config);
}

/** The tools with any configuration of the client, for example a kubeconfig file for a check by hand. */
export function kubeFromConfig(config: KubeConfig): KubeApi {
  const batch = config.makeApiClient(BatchV1Api);
  const core = config.makeApiClient(CoreV1Api);
  return {
    async createJob(namespace, body) {
      const created = await batch.createNamespacedJob({ namespace, body });
      return { name: created.metadata?.name ?? '' };
    },
    async listJobs(namespace, labelSelector) {
      return (await batch.listNamespacedJob({ namespace, labelSelector })).items.map(toJob);
    },
    async getJob(namespace, name) {
      try {
        return toJob(await batch.readNamespacedJob({ namespace, name }));
      } catch (error) {
        if (error instanceof ApiException && error.code === 404) return null;
        throw error;
      }
    },
    async listPods(namespace, labelSelector) {
      return (await core.listNamespacedPod({ namespace, labelSelector })).items.map(toPod);
    },
    async podLog(namespace, name, { container, tailLines, sinceSeconds }) {
      return core.readNamespacedPodLog({ namespace, name, container, tailLines, sinceSeconds });
    },
  };
}

export function toJob(job: V1Job): KubeJob {
  const failed = job.status?.conditions?.find(condition => condition.type === 'Failed' && condition.status === 'True');
  const done = job.status?.completionTime ?? failed?.lastTransitionTime;
  return {
    name: job.metadata?.name ?? '',
    createdAt: new Date(job.metadata?.creationTimestamp ?? 0),
    annotations: job.metadata?.annotations ?? {},
    active: job.status?.active ?? 0,
    succeeded: job.status?.succeeded ?? 0,
    failed: job.status?.failed ?? 0,
    completedAt: done ? new Date(done) : null,
    failedReason: failed?.reason ?? null,
  };
}

export function toPod(pod: V1Pod): KubePod {
  return {
    name: pod.metadata?.name ?? '',
    phase: pod.status?.phase ?? 'Unknown',
    createdAt: new Date(pod.metadata?.creationTimestamp ?? 0),
    nodeName: pod.spec?.nodeName ?? null,
    containers: (pod.status?.containerStatuses ?? []).map(status => {
      const [state, detail] = Object.entries(status.state ?? {}).find(([, value]) => value) ?? ['unknown', undefined];
      const reason = (detail as { reason?: string } | undefined)?.reason;
      return { name: status.name, ready: status.ready, restarts: status.restartCount, state: reason ? `${state}: ${reason}` : state };
    }),
  };
}
