export enum NetworkType {
  Sepolia = 'sepolia',
  Mainnet = 'mainnet',
  SepoliaAlpha = 'sepolia-alpha',
  Zeronet = 'zeronet',
}

export enum TaskStatus {
  Executed = 'EXECUTED',
  ReadyToSign = 'READY TO SIGN',
  Pending = 'PENDING',
}

export type TaskLifecycle = 'active' | 'standby';

export interface Upgrade {
  id: string;
  name: string;
  description: string;
  date?: string;
  lifecycle: TaskLifecycle;
  network: NetworkType;
  status?: TaskStatus;
}
