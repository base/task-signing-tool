import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest } from 'next/server';
import type { ValidationServiceOpts } from '@/lib/validation-service';
import { NetworkType, type ValidationData } from '@/lib/types';
import { TaskCatalogError, type TaskCatalogErrorKind } from '@/lib/task-catalog';
import { SimulationInProgressError } from '@/lib/state-diff';
import { createAbortError } from '@/lib/abort';

const mockValidateUpgrade = jest.fn<(opts: ValidationServiceOpts) => Promise<ValidationData>>();
const actualValidationService = await import('@/lib/validation-service');

jest.unstable_mockModule('@/lib/validation-service', () => ({
  ...actualValidationService,
  validateUpgrade: mockValidateUpgrade,
}));

const { POST } = await import('../route');

function createRequest(body: Record<string, unknown>, signal?: AbortSignal): NextRequest {
  return new NextRequest('http://localhost/api/validate', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
    signal,
  });
}

describe('POST /api/validate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockValidateUpgrade.mockResolvedValue({} as ValidationData);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[TaskCatalogErrorKind, number]>([
    ['invalid-id', 400],
    ['outside-root', 403],
    ['not-found', 404],
    ['invalid-profile', 422],
  ])('maps catalog error %s to status %i with its exact message', async (kind, status) => {
    mockValidateUpgrade.mockRejectedValue(new TaskCatalogError(kind, `Profile error: ${kind}`));

    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'mainnet',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: `Profile error: ${kind}` });
  });

  it('maps SimulationInProgressError to 409 with its message', async () => {
    const err = new SimulationInProgressError();
    mockValidateUpgrade.mockRejectedValue(err);

    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'mainnet',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: err.message });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('maps ValidationInProgressError to 409 with its message', async () => {
    const err = new actualValidationService.ValidationInProgressError();
    mockValidateUpgrade.mockRejectedValue(err);

    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'mainnet',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: err.message });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('returns 499 without logging an error when the client aborts the request', async () => {
    const controller = new AbortController();
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    mockValidateUpgrade.mockImplementation(async () => {
      controller.abort();
      throw createAbortError('Command "forge" was aborted.');
    });

    try {
      const res = await POST(
        createRequest(
          {
            upgradeId: '2025-08-01-upgrade-qux',
            network: 'mainnet',
            userType: 'base-sc',
          },
          controller.signal
        )
      );

      expect(res.status).toBe(499);
      expect(await res.json()).toEqual({ error: 'Request aborted' });
      expect(console.error).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('returns 499 without logging an error when req.signal aborts with ResponseAborted', async () => {
    const controller = new AbortController();
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    const responseAborted = new Error('Response aborted');
    responseAborted.name = 'ResponseAborted';
    mockValidateUpgrade.mockImplementation(async () => {
      controller.abort(responseAborted);
      throw responseAborted;
    });

    try {
      const res = await POST(
        createRequest(
          {
            upgradeId: '2025-08-01-upgrade-qux',
            network: 'mainnet',
            userType: 'base-sc',
          },
          controller.signal
        )
      );

      expect(res.status).toBe(499);
      expect(await res.json()).toEqual({ error: 'Request aborted' });
      expect(console.error).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('does not swallow non-abort errors as 499 when req.signal happens to be aborted', async () => {
    const controller = new AbortController();
    mockValidateUpgrade.mockImplementation(async () => {
      controller.abort();
      throw new Error('Simulation failed');
    });

    const res = await POST(
      createRequest(
        {
          upgradeId: '2025-08-01-upgrade-qux',
          network: 'mainnet',
          userType: 'base-sc',
        },
        controller.signal
      )
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Simulation failed' });
    expect(console.error).toHaveBeenCalled();
  });

  it.each([
    [new Error('Simulation failed'), 'Simulation failed'],
    ['unexpected rejection', 'Validation failed'],
  ])('keeps a non-catalog rejection %p at 500 with the exact body', async (error, message) => {
    mockValidateUpgrade.mockRejectedValue(error);

    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'mainnet',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: message });
  });

  it('accepts zeronet as a supported network', async () => {
    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'zeronet',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(200);
    expect(mockValidateUpgrade).toHaveBeenCalledWith({
      upgradeId: '2025-08-01-upgrade-qux',
      network: NetworkType.Zeronet,
      taskConfigFileName: 'base-sc',
      signal: expect.any(AbortSignal),
    });
  });

  it('rejects unsupported networks and lists zeronet in supported values', async () => {
    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'hoodi',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(400);
    expect(mockValidateUpgrade).not.toHaveBeenCalled();

    const body = await res.json();
    expect(body.message).toMatch(/unsupported network/i);
    expect(body.message).toContain('zeronet');
  });

  it('rejects removed sepolia-alpha network', async () => {
    const res = await POST(
      createRequest({
        upgradeId: '2025-08-01-upgrade-qux',
        network: 'sepolia-alpha',
        userType: 'base-sc',
      })
    );

    expect(res.status).toBe(400);
    expect(mockValidateUpgrade).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.message).toBe(
      'Unsupported network: sepolia-alpha. Supported networks are sepolia, mainnet, zeronet'
    );
  });
});
