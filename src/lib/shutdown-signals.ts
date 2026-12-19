import os from 'os';
import { createAbortError, isAbortError } from './abort';

export const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function signalExitCode(sig: NodeJS.Signals): number {
  return 128 + (os.constants.signals[sig] ?? 0);
}

/**
 * Runs an abortable async operation under CLI shutdown signal handling.
 * The first SIGINT/SIGTERM/SIGHUP aborts the passed AbortSignal for graceful teardown;
 * a repeat signal forces immediate exit so subprocess 'exit' listeners send SIGKILL.
 * Intended for a single top-level CLI entrypoint; concurrent calls share process signal listeners.
 */
export async function runWithShutdownSignals<T>(
  run: (signal: AbortSignal) => Promise<T>
): Promise<
  { aborted: true; signal: NodeJS.Signals; exitCode: number } | { aborted: false; value: T }
> {
  const abortController = new AbortController();
  let receivedSignal: NodeJS.Signals | null = null;
  const onSignal = (sig: NodeJS.Signals) => {
    if (receivedSignal) {
      process.exit(signalExitCode(sig));
    }
    receivedSignal = sig;
    abortController.abort(createAbortError(`Received ${sig}`));
  };
  for (const sig of SHUTDOWN_SIGNALS) {
    process.on(sig, onSignal);
  }

  try {
    const value = await run(abortController.signal);
    if (receivedSignal) {
      return { aborted: true, signal: receivedSignal, exitCode: signalExitCode(receivedSignal) };
    }
    return { aborted: false, value };
  } catch (err) {
    if (receivedSignal && isAbortError(err)) {
      return { aborted: true, signal: receivedSignal, exitCode: signalExitCode(receivedSignal) };
    }
    throw err;
  } finally {
    for (const sig of SHUTDOWN_SIGNALS) {
      process.off(sig, onSignal);
    }
  }
}
