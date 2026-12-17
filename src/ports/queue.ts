import type { DeliveryPayload, PlatformId } from "../domain/types.js";

export interface SearchCheckJobData {
  searchId: number;
  platform: PlatformId;
}

export interface QueuePort {
  enqueueSearchCheck(job: SearchCheckJobData, opts?: { delayMs?: number; jobId?: string }): Promise<void>;
  enqueueDeliveries(jobs: DeliveryPayload[]): Promise<void>;
  startSearchWorker(
    handler: (job: SearchCheckJobData) => Promise<void>,
    concurrency?: number,
  ): Promise<void>;
  startDeliveryWorker(
    handler: (job: DeliveryPayload) => Promise<void>,
    concurrency?: number,
  ): Promise<void>;
  close(): Promise<void>;
}
