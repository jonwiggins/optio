import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { KubeConfig, CoreV1Api, AppsV1Api, CustomObjectsApi } from "@kubernetes/client-node";
import { db } from "../db/client.js";
import { tasks, podHealthEvents, repos } from "../db/schema.js";
import { getRepoPodView, listRepoPodViews } from "../services/repo-pool-service.js";
import { deletePod } from "../services/agent-pod-pool.js";
import { eq, desc, and, inArray, isNull, sql } from "drizzle-orm";
import { requireDeploymentAdmin, requireRole } from "../plugins/auth.js";
import { getVersionInfo, isLocalDev, isUpdateCheckEnabled } from "../services/version-service.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";

const healthEventsQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(50)
      .describe("Max number of events (1–1000)"),
  })
  .describe("Query parameters for pod health events");

const updateBodySchema = z
  .object({
    targetVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/, "Must be a valid semver version")
      .describe("Target version in semver format (e.g. `1.2.3`)"),
  })
  .describe("Body for triggering a self-update");

const ClusterOverviewResponseSchema = z.unknown();
const ClusterPodsResponseSchema = z.object({ pods: z.array(z.unknown()) });
const ClusterPodResponseSchema = z.object({ pod: z.unknown() });
const HealthEventsResponseSchema = z.object({ events: z.array(z.unknown()) });
const OkResponseSchema = z.object({ ok: z.boolean() });
const VersionInfoResponseSchema = z.unknown();
const UpdateResponseSchema = z.object({
  ok: z.boolean(),
  targetVersion: z.string(),
  message: z.string(),
});

function getK8sConfig() {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  return kc;
}

function getK8sApi() {
  return getK8sConfig().makeApiClient(CoreV1Api);
}

const NAMESPACE = process.env.OPTIO_NAMESPACE ?? "optio";

function getAppsApi() {
  return getK8sConfig().makeApiClient(AppsV1Api);
}

function getMetricsApi() {
  return getK8sConfig().makeApiClient(CustomObjectsApi);
}

/** Fetch metrics from the K8s Metrics API via the client library */
async function fetchNodeMetrics(): Promise<NodeMetrics[] | null> {
  try {
    const api = getMetricsApi();
    const res = await api.listClusterCustomObject({
      group: "metrics.k8s.io",
      version: "v1beta1",
      plural: "nodes",
    });
    return res.items ?? null;
  } catch {
    return null;
  }
}

async function fetchPodMetrics(namespace: string): Promise<PodMetrics[] | null> {
  try {
    const api = getMetricsApi();
    const res = await api.listNamespacedCustomObject({
      group: "metrics.k8s.io",
      version: "v1beta1",
      namespace,
      plural: "pods",
    });
    return res.items ?? null;
  } catch {
    return null;
  }
}

interface MetricsUsage {
  cpu: string;
  memory: string;
}
interface NodeMetrics {
  metadata: { name: string };
  usage: MetricsUsage;
}
interface PodMetrics {
  metadata: { name: string };
  containers: Array<{ name: string; usage: MetricsUsage }>;
}

function parseCpuNano(cpu: string): number {
  // "183270758n" -> nanocores, "100m" -> millicores, "1" -> cores
  if (cpu.endsWith("n")) return parseInt(cpu, 10);
  if (cpu.endsWith("m")) return parseInt(cpu, 10) * 1_000_000;
  return parseInt(cpu, 10) * 1_000_000_000;
}

function parseMemoryKi(mem: string): number {
  // "1414112Ki" -> Ki
  if (mem.endsWith("Ki")) return parseInt(mem, 10);
  if (mem.endsWith("Mi")) return parseInt(mem, 10) * 1024;
  if (mem.endsWith("Gi")) return parseInt(mem, 10) * 1048576;
  return parseInt(mem, 10) / 1024; // assume bytes
}

function formatCpuPercent(usageNano: number, capacityCores: number): number {
  return Math.round((usageNano / (capacityCores * 1_000_000_000)) * 100);
}

function formatMemoryGi(ki: number): string {
  return (ki / 1048576).toFixed(1);
}

export async function clusterRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  // Cluster overview: nodes, all pods, services, resource summary — admin only
  app.get(
    "/api/cluster/overview",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "getClusterOverview",
        summary: "Get cluster overview",
        description:
          "Return an aggregate snapshot of the Optio cluster: nodes, all " +
          "pods in the namespace, services, recent events, and resource " +
          "utilization from metrics-server if available. Requires a deployment admin.",
        tags: ["Cluster"],
        response: { 200: ClusterOverviewResponseSchema, 500: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      try {
        const api = getK8sApi();

        // listNode requires ClusterRole — gracefully return empty when unavailable
        // (e.g. namespace-only RBAC with no cluster-wide permissions)
        const listNodeSafe = async () => {
          try {
            return await api.listNode({ limit: 50 });
          } catch {
            return { items: [] };
          }
        };

        const [nodeList, podList, serviceList, eventList] = await Promise.all([
          listNodeSafe(),
          api.listNamespacedPod({ namespace: NAMESPACE }),
          api.listNamespacedService({ namespace: NAMESPACE }),
          api.listNamespacedEvent({ namespace: NAMESPACE, limit: 30 }),
        ]);

        // Fetch metrics (gracefully fail if metrics-server not installed or
        // ClusterRole unavailable for node metrics)
        const [nodeMetricsItems, podMetricsItems] = await Promise.all([
          fetchNodeMetrics(),
          fetchPodMetrics(NAMESPACE),
        ]);

        const nodeMetricsMap = new Map(
          (nodeMetricsItems ?? []).map((m) => [m.metadata.name, m.usage]),
        );
        const podMetricsMap = new Map(
          (podMetricsItems ?? []).map((m) => [
            m.metadata.name,
            m.containers.reduce(
              (acc, c) => ({
                cpu: acc.cpu + parseCpuNano(c.usage.cpu),
                memoryKi: acc.memoryKi + parseMemoryKi(c.usage.memory),
              }),
              { cpu: 0, memoryKi: 0 },
            ),
          ]),
        );

        const nodes = (nodeList.items ?? []).map((n) => {
          const name = n.metadata?.name ?? "";
          const capacityCpu = parseInt(n.status?.capacity?.["cpu"] ?? "0", 10);
          const capacityMemKi = parseMemoryKi(n.status?.capacity?.["memory"] ?? "0");
          const usage = nodeMetricsMap.get(name);
          const usageCpuNano = usage ? parseCpuNano(usage.cpu) : null;
          const usageMemKi = usage ? parseMemoryKi(usage.memory) : null;

          return {
            name,
            status:
              n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True"
                ? "Ready"
                : "NotReady",
            kubeletVersion: n.status?.nodeInfo?.kubeletVersion,
            os: n.status?.nodeInfo?.osImage,
            arch: n.status?.nodeInfo?.architecture,
            cpu: n.status?.capacity?.["cpu"],
            memory: n.status?.capacity?.["memory"],
            containerRuntime: n.status?.nodeInfo?.containerRuntimeVersion,
            // Resource usage
            cpuPercent: usageCpuNano !== null ? formatCpuPercent(usageCpuNano, capacityCpu) : null,
            memoryUsedGi: usageMemKi !== null ? formatMemoryGi(usageMemKi) : null,
            memoryTotalGi: formatMemoryGi(capacityMemKi),
          };
        });

        const pods = (podList.items ?? []).map((p) => {
          const containerStatus = p.status?.containerStatuses?.[0];
          const waiting = containerStatus?.state?.waiting;
          const running = containerStatus?.state?.running;
          const terminated = containerStatus?.state?.terminated;
          const podName = p.metadata?.name ?? "";
          const metrics = podMetricsMap.get(podName);

          return {
            name: podName,
            phase: p.status?.phase,
            status:
              waiting?.reason ??
              (running ? "Running" : (terminated?.reason ?? p.status?.phase ?? "Unknown")),
            ready: containerStatus?.ready ?? false,
            restarts: containerStatus?.restartCount ?? 0,
            image: containerStatus?.image ?? p.spec?.containers?.[0]?.image,
            nodeName: p.spec?.nodeName,
            ip: p.status?.podIP,
            startedAt: running?.startedAt ?? p.status?.startTime,
            labels: p.metadata?.labels ?? {},
            isOptioManaged: p.metadata?.labels?.["managed-by"] === "optio",
            isInfra: !!(
              p.metadata?.labels?.["app"] &&
              ["postgres", "redis"].includes(p.metadata.labels["app"])
            ),
            // Resource usage
            cpuMillicores: metrics ? Math.round(metrics.cpu / 1_000_000) : null,
            memoryMi: metrics ? Math.round(metrics.memoryKi / 1024) : null,
          };
        });

        const services = (serviceList.items ?? []).map((s) => ({
          name: s.metadata?.name,
          type: s.spec?.type,
          clusterIP: s.spec?.clusterIP,
          ports: s.spec?.ports?.map((p) => ({
            port: p.port,
            targetPort: p.targetPort,
            protocol: p.protocol,
          })),
        }));

        const events = (eventList.items ?? [])
          .sort((a, b) => {
            const aTime = a.lastTimestamp ?? a.metadata?.creationTimestamp ?? "";
            const bTime = b.lastTimestamp ?? b.metadata?.creationTimestamp ?? "";
            return String(bTime).localeCompare(String(aTime));
          })
          .slice(0, 20)
          .map((e) => ({
            type: e.type,
            reason: e.reason,
            message: e.message,
            involvedObject: e.involvedObject?.name,
            count: e.count,
            lastTimestamp: e.lastTimestamp ?? e.metadata?.creationTimestamp,
          }));

        // Get Optio-specific data (scoped to workspace if available)
        const workspaceId = req.user?.workspaceId;
        const repoPodRecords = await listRepoPodViews(workspaceId);

        // Get per-repo task indicators: queued counts and maxConcurrentTasks
        const repoUrls = repoPodRecords.map((rp) => rp.repoUrl);

        // Queued task counts per repo
        const queuedCounts =
          repoUrls.length > 0
            ? await db
                .select({
                  repoUrl: tasks.repoUrl,
                  count: sql<number>`count(*)::int`,
                })
                .from(tasks)
                .where(
                  and(
                    inArray(tasks.repoUrl, repoUrls),
                    inArray(tasks.state, ["queued", "pending"]),
                  ),
                )
                .groupBy(tasks.repoUrl)
            : [];

        const queuedMap = new Map(queuedCounts.map((r) => [r.repoUrl, r.count]));

        // Live running/provisioning task count per pod (derived from actual task states)
        const runningCounts = await db
          .select({
            podId: tasks.lastPodId,
            count: sql<number>`count(*)::int`,
          })
          .from(tasks)
          .where(
            sql`${tasks.state} IN ('running', 'provisioning') AND ${tasks.lastPodId} IS NOT NULL`,
          )
          .groupBy(tasks.lastPodId);

        const runningCountMap = new Map(runningCounts.map((r) => [r.podId, r.count]));

        // Scaling config per repo
        const repoConfigs =
          repoUrls.length > 0
            ? await db
                .select({
                  repoUrl: repos.repoUrl,
                  maxConcurrentTasks: repos.maxConcurrentTasks,
                  maxPodInstances: repos.maxPodInstances,
                  maxAgentsPerPod: repos.maxAgentsPerPod,
                })
                .from(repos)
                .where(inArray(repos.repoUrl, repoUrls))
            : [];

        const repoConfigMap = new Map(repoConfigs.map((r) => [r.repoUrl, r]));

        // Enrich repo pod records with task indicators and scaling config
        // Use the live-derived running count instead of the stored counter, which can drift
        const enrichedRepoPods = repoPodRecords.map((rp) => {
          const config = repoConfigMap.get(rp.repoUrl);
          const liveCount = runningCountMap.get(rp.id) ?? 0;
          return {
            ...rp,
            activeTaskCount: liveCount,
            queuedTaskCount: queuedMap.get(rp.repoUrl) ?? 0,
            maxConcurrentTasks: config?.maxConcurrentTasks ?? 2,
            maxPodInstances: config?.maxPodInstances ?? 1,
            maxAgentsPerPod: config?.maxAgentsPerPod ?? 2,
          };
        });

        reply.send({
          nodes,
          pods,
          services,
          events,
          repoPods: enrichedRepoPods,
          metricsAvailable: nodeMetricsItems !== null,
          summary: {
            totalPods: pods.length,
            runningPods: pods.filter((p) => p.status === "Running").length,
            agentPods: pods.filter((p) => p.isOptioManaged).length,
            infraPods: pods.filter((p) => p.isInfra).length,
            totalNodes: nodes.length,
            readyNodes: nodes.filter((n) => n.status === "Ready").length,
          },
        });
      } catch (err) {
        reply.status(500).send({ error: String(err) });
      }
    },
  );

  // Keep the existing pod detail endpoints — admin only
  app.get(
    "/api/cluster/pods",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "listClusterPods",
        summary: "List cluster repo pods",
        description:
          "Return all repo pod records for the current workspace with their " +
          "recent tasks enriched inline. Requires `admin` role.",
        tags: ["Cluster"],
        response: { 200: ClusterPodsResponseSchema, 500: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      try {
        const workspaceId = req.user?.workspaceId;
        const pods = await listRepoPodViews(workspaceId);
        const podStatuses = await Promise.all(
          pods.map(async (pod) => {
            const recentTasks = await db
              .select({
                id: tasks.id,
                title: tasks.title,
                state: tasks.state,
                agentType: tasks.agentType,
                createdAt: tasks.createdAt,
              })
              .from(tasks)
              .where(
                and(
                  eq(tasks.repoUrl, pod.repoUrl),
                  pod.workspaceId
                    ? eq(tasks.workspaceId, pod.workspaceId)
                    : isNull(tasks.workspaceId),
                ),
              )
              .orderBy(desc(tasks.createdAt))
              .limit(10);

            return { ...pod, recentTasks };
          }),
        );
        reply.send({ pods: podStatuses });
      } catch (err) {
        reply.status(500).send({ error: String(err) });
      }
    },
  );

  app.get(
    "/api/cluster/pods/:id",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "getClusterPod",
        summary: "Get a cluster pod",
        description:
          "Fetch a single pod record with its recent tasks and live K8s " +
          "state (phase, restarts, image, node, resources). Requires `admin` role.",
        tags: ["Cluster"],
        params: IdParamsSchema,
        response: { 200: ClusterPodResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const pod = await getRepoPodView(id);
      if (!pod) return reply.status(404).send({ error: "Pod not found" });
      const wsId = req.user?.workspaceId;
      if (wsId && pod.workspaceId !== wsId) {
        return reply.status(404).send({ error: "Pod not found" });
      }

      const podTasks = await db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.repoUrl, pod.repoUrl),
            pod.workspaceId ? eq(tasks.workspaceId, pod.workspaceId) : isNull(tasks.workspaceId),
          ),
        )
        .orderBy(desc(tasks.createdAt))
        .limit(20);

      // Get K8s pod info if we have a pod name
      let k8sPod = null;
      if (pod.podName) {
        try {
          const api = getK8sApi();
          const p = await api.readNamespacedPod({ name: pod.podName, namespace: NAMESPACE });
          const cs = p.status?.containerStatuses?.[0];
          k8sPod = {
            phase: p.status?.phase,
            status:
              cs?.state?.waiting?.reason ?? (cs?.state?.running ? "Running" : p.status?.phase),
            ready: cs?.ready,
            restarts: cs?.restartCount,
            image: cs?.image ?? p.spec?.containers?.[0]?.image,
            ip: p.status?.podIP,
            nodeName: p.spec?.nodeName,
            startedAt: cs?.state?.running?.startedAt ?? p.status?.startTime,
            resources: p.spec?.containers?.[0]?.resources,
          };
        } catch {
          k8sPod = null;
        }
      }

      // Derive the live active task count from actual running/provisioning tasks
      const [{ count: liveActiveCount }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(
          sql`${tasks.state} IN ('running', 'provisioning') AND ${tasks.lastPodId} = ${pod.id}`,
        );

      reply.send({ pod: { ...pod, activeTaskCount: liveActiveCount, tasks: podTasks, k8sPod } });
    },
  );

  // Pod health events — admin only
  app.get(
    "/api/cluster/health-events",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "listPodHealthEvents",
        summary: "List pod health events",
        description:
          "Return recent pod health events (crashes, OOM kills, restarts, " +
          "etc.) newest first. Requires a deployment admin.",
        tags: ["Cluster"],
        querystring: healthEventsQuerySchema,
        response: { 200: HealthEventsResponseSchema },
      },
    },
    async (req, reply) => {
      const limit = req.query.limit;
      const events = await db
        .select()
        .from(podHealthEvents)
        .orderBy(desc(podHealthEvents.createdAt))
        .limit(limit);
      reply.send({ events });
    },
  );

  // Force restart a repo pod — admin only
  app.post(
    "/api/cluster/pods/:id/restart",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "restartClusterPod",
        summary: "Force restart a repo pod",
        description:
          "Destroy a repo pod and clear its DB record so the next task " +
          "recreates it. Records a `restarted` event in pod_health_events. " +
          "Requires a deployment admin.",
        tags: ["Cluster"],
        params: IdParamsSchema,
        response: { 200: OkResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const pod = await getRepoPodView(id);
      if (!pod) return reply.status(404).send({ error: "Pod not found" });
      const wsId = req.user?.workspaceId;
      if (wsId && pod.workspaceId !== wsId) {
        return reply.status(404).send({ error: "Pod not found" });
      }

      // Destroy the pod
      if (pod.podName) {
        try {
          const { getRuntime } = await import("../services/container-service.js");
          const runtime = getRuntime();
          await runtime.destroy({ id: pod.podId ?? pod.podName, name: pod.podName });
        } catch {}
      }

      // Clear the record — next task will recreate it
      await deletePod(id);

      await db.insert(podHealthEvents).values({
        workspaceId: pod.workspaceId ?? null,
        repoPodId: id,
        repoUrl: pod.repoUrl,
        eventType: "restarted",
        podName: pod.podName,
        message: "Manual restart via API",
      });

      reply.send({ ok: true });
    },
  );

  // Version check — any authenticated user can read
  app.get(
    "/api/cluster/version",
    {
      schema: {
        operationId: "getClusterVersion",
        summary: "Get the running Optio version",
        description:
          "Return the current version info (git SHA, image tag, build date, " +
          "latest release available). Any authenticated user can call this.",
        tags: ["Cluster"],
        response: { 200: VersionInfoResponseSchema, 500: ErrorResponseSchema },
      },
    },
    async (_req, reply) => {
      try {
        const info = await getVersionInfo();
        reply.send(info);
      } catch (err) {
        reply.status(500).send({ error: String(err) });
      }
    },
  );

  // Trigger update — admin only
  app.post(
    "/api/cluster/update",
    {
      // Rolls the deployment everyone shares: a workspace admin isn't enough.
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "triggerClusterUpdate",
        summary: "Trigger a self-update",
        description:
          "Roll the optio-api deployment (its api and web containers) to a new image tag. " +
          "Only available in production deployments (fails in local dev) that " +
          "haven't turned updates off (`OPTIO_UPDATE_CHECK=false`, 409). " +
          "Requires a deployment admin.",
        tags: ["Cluster"],
        body: updateBodySchema,
        response: {
          200: UpdateResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          409: ErrorResponseSchema,
          500: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // Upgrades go through the deployment's own pipeline (Helm, Zarf):
      // patching the Deployment here would pull an image it may not reach
      // and drift from what the next upgrade applies.
      if (!isUpdateCheckEnabled()) {
        return reply.status(409).send({
          error: "Updates are managed by the deployment (OPTIO_UPDATE_CHECK=false)",
        });
      }
      if (isLocalDev()) {
        return reply
          .status(400)
          .send({ error: "Self-update is not available in local development mode" });
      }

      const { targetVersion } = req.body;

      const imageOwner = process.env.OPTIO_IMAGE_OWNER ?? "jonwiggins";
      const registry = "ghcr.io";

      // The API and the web UI are two containers in one Deployment
      // (helm/optio/templates/api-deployment.yaml).
      const apiImage = `${registry}/${imageOwner}/optio-api:${targetVersion}`;
      const webImage = `${registry}/${imageOwner}/optio-web:${targetVersion}`;

      try {
        const appsApi = getAppsApi();
        await appsApi.patchNamespacedDeployment({
          name: process.env.OPTIO_API_DEPLOYMENT ?? "optio-api",
          namespace: NAMESPACE,
          body: {
            spec: {
              template: {
                spec: {
                  containers: [
                    { name: "api", image: apiImage },
                    { name: "web", image: webImage },
                  ],
                },
              },
            },
          },
        });

        reply.send({
          ok: true,
          targetVersion,
          message: `Rolling update to v${targetVersion} initiated. The API will restart shortly.`,
        });
      } catch (err) {
        reply.status(500).send({ error: `Failed to trigger update: ${String(err)}` });
      }
    },
  );
}
