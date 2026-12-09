import { describe, expect, it, jest } from '@jest/globals';
import os from 'os';
import { runWithShutdownSignals } from '../shutdown-signals';
import { createAbortError } from '../abort';

describe('runWithShutdownSignals', () => {
  it('returns the value and removes signal listeners on clean completion', async () => {
    const beforeInt = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');
    const beforeHup = process.listenerCount('SIGHUP');

    const res = await runWithShutdownSignals(async () => 'ok');

    expect(res).toEqual({ aborted: false, value: 'ok' });
    expect(process.listenerCount('SIGINT')).toBe(beforeInt);
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
    expect(process.listenerCount('SIGHUP')).toBe(beforeHup);
  });

  it('aborts the signal, returns 128+signum on AbortError, and removes listeners', async () => {
    const beforeInt = process.listenerCount('SIGINT');
    let observedAbort = false;
    let observedReason: unknown;

    const res = await runWithShutdownSignals(
      signal =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              observedReason = signal.reason;
              reject(createAbortError('aborted'));
            },
            { once: true }
          );
          process.emit('SIGINT', 'SIGINT');
        })
    );

    expect(observedAbort).toBe(true);
    expect(observedReason).toBeInstanceOf(Error);
    expect((observedReason as Error).name).toBe('AbortError');
    expect((observedReason as Error).message).toContain('SIGINT');
    expect(res).toEqual({
      aborted: true,
      signal: 'SIGINT',
      exitCode: 128 + os.constants.signals.SIGINT,
    });
    expect(process.listenerCount('SIGINT')).toBe(beforeInt);
  });

  it('treats a run that resolves after receiving a signal as aborted', async () => {
    const res = await runWithShutdownSignals(async () => {
      process.emit('SIGTERM', 'SIGTERM');
      return 'late-result';
    });

    expect(res).toEqual({
      aborted: true,
      signal: 'SIGTERM',
      exitCode: 128 + os.constants.signals.SIGTERM,
    });
  });

  it('treats errors wrapping an AbortError in cause as aborted after a signal', async () => {
    const res = await runWithShutdownSignals(async () => {
      process.emit('SIGINT', 'SIGINT');
      throw new Error('HTTP request failed', { cause: createAbortError('aborted') });
    });

    expect(res).toEqual({
      aborted: true,
      signal: 'SIGINT',
      exitCode: 128 + os.constants.signals.SIGINT,
    });
  });

  it('rethrows non-abort errors even after a signal and still removes listeners', async () => {
    const beforeHup = process.listenerCount('SIGHUP');

    await expect(
      runWithShutdownSignals(async () => {
        process.emit('SIGHUP', 'SIGHUP');
        throw new Error('real failure');
      })
    ).rejects.toThrow('real failure');

    expect(process.listenerCount('SIGHUP')).toBe(beforeHup);
  });

  it('calls process.exit with 128+signum immediately on a repeat signal', async () => {
    const exitSentinel = new Error('forced-exit');
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw exitSentinel;
    }) as never);

    try {
      await expect(
        runWithShutdownSignals(async () => {
          process.emit('SIGINT', 'SIGINT');
          process.emit('SIGTERM', 'SIGTERM');
          return 'unreachable';
        })
      ).rejects.toBe(exitSentinel);

      expect(exitSpy).toHaveBeenCalledWith(128 + os.constants.signals.SIGTERM);
    } finally {
      exitSpy.mockRestore();
    }
  });
});
