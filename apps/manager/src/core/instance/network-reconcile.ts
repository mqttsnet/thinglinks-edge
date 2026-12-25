/** 启动时恢复 Manager 到历史实例网络；单实例故障不能阻塞控制台启动。 */
export type NetworkReconcileResult =
  | { id: string; ok: true }
  | { id: string; ok: false; error: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function reconcileOne(
  id: string,
  reconnect: (instanceId: string, signal: AbortSignal) => Promise<void>,
  timeoutMs: number,
): Promise<NetworkReconcileResult> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let complete = false;
    const finish = (result: NetworkReconcileResult) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      controller.abort(new Error(`${timeoutMs}ms 内未完成网络恢复`));
      finish({ id, ok: false, error: `${timeoutMs}ms 内未完成网络恢复` });
    }, timeoutMs);

    Promise.resolve().then(() => reconnect(id, controller.signal)).then(
      () => finish({ id, ok: true }),
      (error: unknown) => finish({ id, ok: false, error: errorText(error) }),
    );
  });
}

/** 并发恢复，且每个实例都有边界；返回结果供调用方逐项清晰告警。 */
export async function reconcileInstanceNetworks(
  ids: readonly string[],
  reconnect: (instanceId: string, signal: AbortSignal) => Promise<void>,
  timeoutMs: number,
): Promise<NetworkReconcileResult[]> {
  return Promise.all(ids.map((id) => reconcileOne(id, reconnect, timeoutMs)));
}

/**
 * 在 Docker Desktop 上，Manager 停止前先退出全部实例网络，启动时再由 reconcileInstanceNetworks 接回。
 *
 * Docker Desktop 在容器启动时选一个网络里的地址做主机端口转发，不看网关优先级，以后也不重新选。
 * 选中实例网络时，删除那个实例会让控制台端口一直不通，只有重启 Manager 才恢复。重启前退出实例网络，
 * 就只剩主网络可选。Linux 上的 Docker 不经过这层转发，不需要处理。
 */
export async function releaseInstanceNetworks(
  ids: readonly string[],
  docker: { isDockerDesktop(): Promise<boolean>; releaseManager(instanceId: string): Promise<void> },
  timeoutMs: number,
): Promise<NetworkReconcileResult[]> {
  if (ids.length === 0 || !await docker.isDockerDesktop()) return [];
  return reconcileInstanceNetworks(ids, (id) => docker.releaseManager(id), timeoutMs);
}
