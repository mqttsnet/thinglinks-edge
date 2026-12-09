/**
 * 收到停止信号时走一遍 Fastify 的关闭流程（preClose / onClose 钩子：异常检测基线落盘、
 * 编辑器端口与观察器释放……），而不是让进程被信号直接打死。
 *
 * docker stop 先发 SIGTERM，默认 10 秒后才 SIGKILL；这里自己留 8 秒，关不完就以 1 退出，
 * 免得卡在某个不肯结束的长连接上、最后被 SIGKILL 连日志都来不及写。
 */
export interface StopOptions {
  graceMs?: number;
  exit?: (code: number) => void;
  on?: (signal: NodeJS.Signals, handler: () => void) => void;
  log?: (line: string) => void;
}

export function stopOnSignals(server: { close(): Promise<unknown> }, options: StopOptions = {}): void {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? ((line: string) => console.log(line));
  const on = options.on ?? ((signal: NodeJS.Signals, handler: () => void) => { process.once(signal, handler); });
  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    log(`[shutdown] 收到 ${signal}，正在关闭`);
    const timer = setTimeout(() => { log('[shutdown] 关闭超时，直接退出'); exit(1); }, options.graceMs ?? 8000);
    timer.unref();
    server.close().then(
      () => { clearTimeout(timer); log('[shutdown] 已关闭'); exit(0); },
      (error: unknown) => { clearTimeout(timer); log(`[shutdown] 关闭出错：${(error as Error).message}`); exit(1); },
    );
  };
  on('SIGTERM', () => stop('SIGTERM'));
  on('SIGINT', () => stop('SIGINT'));
}
