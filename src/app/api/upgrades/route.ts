import { availableNetworks } from '@/lib/constants';
import { compareTasks, defaultTaskCatalog } from '@/lib/task-catalog';
import { TaskStatus } from '@/lib/types';
import { NextRequest, NextResponse } from 'next/server';

export function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;

  if (searchParams.get('readyToSign') !== 'true') {
    return NextResponse.json({ error: 'Missing required parameter: readyToSign' }, { status: 400 });
  }

  const allReadyToSignTasks = availableNetworks.flatMap(network => {
    const upgrades = defaultTaskCatalog().listTasks(network);
    return upgrades.filter(upgrade => upgrade.status === TaskStatus.ReadyToSign);
  });

  allReadyToSignTasks.sort(compareTasks);
  return NextResponse.json(allReadyToSignTasks, { status: 200 });
}
