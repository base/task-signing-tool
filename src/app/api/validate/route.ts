import { validateUpgrade } from '@/lib/validation-service';
import { TaskCatalogError, TASK_CATALOG_ERROR_STATUS } from '@/lib/task-catalog';
import { SimulationInProgressError } from '@/lib/state-diff';
import { isAbortError } from '@/lib/abort';
import { NextRequest, NextResponse } from 'next/server';
import { NetworkType } from '@/lib/types';

export async function POST(req: NextRequest) {
  try {
    const json = await req.json();
    const { upgradeId, network, userType } = json;

    if (
      typeof upgradeId !== 'string' ||
      typeof network !== 'string' ||
      typeof userType !== 'string' ||
      !upgradeId.trim() ||
      !network.trim() ||
      !userType.trim()
    ) {
      return NextResponse.json(
        { message: 'Missing required parameters: upgradeId, network, and userType are required' },
        { status: 400 }
      );
    }

    // Validate inputs to prevent path traversal attacks
    const safePathPattern = /^[a-zA-Z0-9_-]+$/;
    if (!safePathPattern.test(upgradeId) || !safePathPattern.test(userType)) {
      return NextResponse.json(
        { message: 'Invalid parameters: upgradeId and userType must only contain alphanumeric characters, underscores, and hyphens' },
        { status: 400 }
      );
    }

    const trimmedUpgradeId = upgradeId.trim();
    const trimmedUserType = userType.trim();
    const normalizedNetwork = network.trim().toLowerCase();

    if (!Object.values(NetworkType).includes(normalizedNetwork as NetworkType)) {
      return NextResponse.json(
        {
          message: `Unsupported network: ${network}. Supported networks are ${Object.values(
            NetworkType
          ).join(', ')}`,
        },
        { status: 400 }
      );
    }

    const validationResult = await validateUpgrade({
      upgradeId: trimmedUpgradeId,
      network: normalizedNetwork as NetworkType,
      taskConfigFileName: trimmedUserType,
      signal: req.signal,
    });

    return NextResponse.json({ success: true, data: validationResult }, { status: 200 });
  } catch (error) {
    if (
      req.signal.aborted &&
      (isAbortError(error) || (error !== undefined && error === req.signal.reason))
    ) {
      console.info('Validation aborted by client');
      return NextResponse.json({ error: 'Request aborted' }, { status: 499 });
    }
    if (error instanceof SimulationInProgressError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error('Validation failed:', error);
    if (error instanceof TaskCatalogError) {
      return NextResponse.json(
        { error: error.message },
        { status: TASK_CATALOG_ERROR_STATUS[error.kind] }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Validation failed' },
      { status: 500 }
    );
  }
}
