/** Read-only adapters for the operations monitor. Never change host settings or instance state. */
import { X509Certificate } from 'node:crypto';
import type Docker from 'dockerode';
import { readHostStats } from '../health/host-stats.ts';
import type { CloudRuntime } from '../cloud/runtime.ts';
import type { CloudConfigRepo } from '../cloud/config-repo.ts';
import { MANAGED_LABEL, type DockerClient } from '../instance/docker-client.ts';
import { containerName } from '../instance/container-spec.ts';
import type { Spool } from '../spool/spool.ts';
import type { AlertSample } from './alerts/types.ts';

export function cloudCertificates(config: ReturnType<CloudConfigRepo['get']>): AlertSample['certificates'] {
  if (!config || !config.enabled || !['mqtts:', 'wss:', 'ssl:'].includes(new URL(config.brokerUrl).protocol)) return [];
  const certificates: NonNullable<AlertSample['certificates']> = [];
  const scope = config.deviceIdentification;
  for (const [role, pem] of [['ca', config.tls.ca], ['client', config.tls.cert]] as const) {
    const chain = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    for (let i = 0; i < chain.length; i++) {
      try { certificates.push({ id: `${scope}/${role}/${i}`, expiresAtMs: Date.parse(new X509Certificate(chain[i]!).validTo) }); }
      catch { certificates.push({ id: `${scope}/${role}/${i}`, expiresAtMs: NaN }); }
    }
  }
  return certificates;
}

export function createAlertSampler(deps: { cloud: CloudRuntime; cloudConfig: CloudConfigRepo; spool: Spool; docker: DockerClient; dataDir: string }): () => Promise<AlertSample> {
  return async () => {
    const status = deps.cloud.status();
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 5000);
    const instances = async (): Promise<AlertSample['instances']> => {
      const states = await deps.docker.list(controller.signal);
      const out: NonNullable<AlertSample['instances']> = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(states.length, 4) }, async () => {
        while (next < states.length) {
          const state = states[next++]!;
          try {
            // Dockerode supports abortSignal even though this version's type lacks it.
            const ref = deps.docker.raw.getContainer(containerName(state.id));
            const inspect = ref.inspect.bind(ref) as unknown as (options: { abortSignal: AbortSignal }) => Promise<Docker.ContainerInspectInfo>;
            const info = await inspect({ abortSignal: controller.signal });
            if (info.Config.Labels?.[MANAGED_LABEL] !== 'true' || info.Config.Labels?.['com.mqttsnet.thinglinks-edge.instance'] !== state.id) continue;
            out.push({ id: state.id, restartCount: info.RestartCount ?? 0, running: info.State.Running, containerId: info.Id });
          } catch { /* Omit unknown observations; never fabricate a recovered state. */ }
        }
      }));
      return out;
    };
    try {
      const [spool, host, runtime] = await Promise.allSettled([deps.spool.metrics(), readHostStats(deps.dataDir), instances()]);
      // A capacity scan can fail on the same disk fault that made append fail.
      // Retain that known write failure instead of hiding it with the unknown capacity.
      const writeHealth = spool.status === 'fulfilled' ? spool.value.writeHealth : deps.spool.writeHealth;
      return {
        cloud: { configured: status.configured, online: status.state === 'online', gatewayId: status.deviceIdentification },
        spool: { usagePercent: spool.status === 'fulfilled' ? spool.value.usagePercent : null,
          writeError: writeHealth === 'failed' ? true : writeHealth === 'healthy' ? false : null },
        diskPercent: host.status === 'fulfilled' ? host.value.diskPercent : null,
        instances: runtime.status === 'fulfilled' ? runtime.value : null,
        certificates: cloudCertificates(deps.cloudConfig.get()),
      };
    } finally { clearTimeout(deadline); }
  };
}
