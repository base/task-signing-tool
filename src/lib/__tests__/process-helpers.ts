import { promises as fs } from 'fs';

export async function waitForFile(filePath: string, timeoutMs: number = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exists = await fs
      .access(filePath)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

export async function waitForPidFile(pidFile: string, timeoutMs: number = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await fs.readFile(pidFile, 'utf-8').catch(() => '');
    const pid = Number(raw.trim());
    if (Number.isInteger(pid) && pid > 0) {
      return pid;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for PID file ${pidFile}`);
}

export async function waitForProcessExit(pid: number, timeoutMs: number = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
        return true;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}
