/**
 * Manager 自己发出的请求分流：内部目标一律直连，其余照旧走环境代理。
 *
 * 为什么不能只靠 NO_PROXY：镜像用 Node 24 的 NODE_USE_ENV_PROXY 接管出网，它的 NO_PROXY
 * 只认精确主机名和域名后缀。compose 里的 `tle-nr-`（前缀）和网络名，对 `tle-nr-<id>`
 * 这种单标签容器名都不生效 —— 配了企业代理的现场，健康探针、节点安装、流程部署、编辑器口令、
 * 设备接入转发全被送去代理（2026-12-10 真容器复现：实例健康、探针却报 fetch failed）。
 * 实例是动态创建的，代理规则又在进程启动时定死，没法逐个补名字，只能在 Manager 里分流。
 *
 * 两条通道分别处理：
 *  - fetch：换掉全局 dispatcher，内部主机走直连 Agent，其余交给读环境变量的代理 Agent；
 *  - node:http：全局 agent 也被代理接管，经它走的内部调用（docker-modem）显式用 directHttpAgent。
 *    编辑器 WebSocket 不用改：ws 自带 createConnection，本就不经全局 agent（真容器实测）。
 */
import { Agent as HttpAgent } from 'node:http';
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from 'undici';

export interface InternalTargets {
  managerContainer: string;
  instancePrefix: string;
  /** DOCKER_HOST 是 tcp:// 时的主机名 */
  dockerHost?: string;
}

/** 环回、Manager 自己、docker 端点、实例容器（按前缀）都算内部 */
export function isInternalHost(hostname: string, targets: InternalTargets): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) return true;
  if (targets.instancePrefix !== '' && host.startsWith(targets.instancePrefix.toLowerCase())) return true;
  return [targets.managerContainer, targets.dockerHost ?? '']
    .some((name) => name !== '' && name.toLowerCase() === host);
}

const hostOf = (origin: Dispatcher.DispatchOptions['origin']): string => {
  if (origin === undefined) return '';
  try { return (typeof origin === 'string' ? new URL(origin) : origin).hostname; } catch { return ''; }
};

/** 内部主机直连、其余交给 outbound 的 dispatcher；outbound 缺省读 HTTP(S)_PROXY / NO_PROXY */
export function internalRouteDispatcher(
  internal: (hostname: string) => boolean,
  outbound: Dispatcher = new EnvHttpProxyAgent(),
  direct: Dispatcher = new Agent(),
): Dispatcher {
  return outbound.compose((dispatch) => (options, handler) =>
    (internal(hostOf(options.origin)) ? direct.dispatch(options, handler) : dispatch(options, handler)));
}

/** node:http 的直连 agent。全局 agent 在开了代理时会被接管，内部调用必须显式用它 */
export const directHttpAgent = new HttpAgent({ keepAlive: true });

let installed = false;

/** 配了代理时由启动流程调用：安装分流，并记下已安装（自动诊断据此不再核对 NO_PROXY） */
export function routeInternalDirect(targets: InternalTargets): void {
  setGlobalDispatcher(internalRouteDispatcher((host) => isInternalHost(host, targets)));
  installed = true;
}

export function internalRouteInstalled(): boolean {
  return installed;
}
