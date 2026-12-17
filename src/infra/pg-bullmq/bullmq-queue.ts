import { Queue, Worker, type ConnectionOptions } from "bullmq";
import { Redis } from "ioredis";

import type { DeliveryPayload } from "../../domain/types.js";
import type { QueuePort, SearchCheckJobData } from "../../ports/queue.js";

const SEARCH_QUEUE_NAME = "platform-search-checks";
const DELIVERY_QUEUE_NAME = "telegram-deliveries";

export class BullMqQueue implements QueuePort {
  private readonly connection: Redis;
  private readonly searchQueue: Queue<SearchCheckJobData>;
  private readonly deliveryQueue: Queue<DeliveryPayload>;
  private searchWorker: Worker<SearchCheckJobData> | null = null;
  private deliveryWorker: Worker<DeliveryPayload> | null = null;

  constructor(redisUrl: string) {
    this.connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const conn = this.connection as unknown as ConnectionOptions;
    this.searchQueue = new Queue<SearchCheckJobData>(SEARCH_QUEUE_NAME, { connection: conn });
    this.deliveryQueue = new Queue<DeliveryPayload>(DELIVERY_QUEUE_NAME, { connection: conn });
  }

  async enqueueSearchCheck(
    job: SearchCheckJobData,
    opts: { delayMs?: number; jobId?: string } = {},
  ): Promise<void> {
    await this.searchQueue.add(`check:${job.platform}:${job.searchId}`, job, {
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      ...(opts.delayMs ? { delay: opts.delayMs } : {}),
      removeOnComplete: 500,
      removeOnFail: 500,
    });
  }

  async enqueueDeliveries(jobs: DeliveryPayload[]): Promise<void> {
    if (jobs.length === 0) return;
    await this.deliveryQueue.addBulk(
      jobs.map((payload) => ({
        name: `deliver:${payload.chatId}:${payload.listing.externalId}`,
        data: payload,
        opts: {
          jobId: `delivery-${payload.jobId}`,
          attempts: 5,
          backoff: { type: "exponential", delay: 5_000 },
          removeOnComplete: 1_000,
          removeOnFail: 1_000,
        },
      })),
    );
  }

  async startSearchWorker(
    handler: (job: SearchCheckJobData) => Promise<void>,
    concurrency = 2,
  ): Promise<void> {
    this.searchWorker = new Worker<SearchCheckJobData>(
      SEARCH_QUEUE_NAME,
      async (job) => {
        await handler(job.data);
      },
      { connection: this.connection as unknown as ConnectionOptions, concurrency },
    );
  }

  async startDeliveryWorker(
    handler: (job: DeliveryPayload) => Promise<void>,
    concurrency = 5,
  ): Promise<void> {
    this.deliveryWorker = new Worker<DeliveryPayload>(
      DELIVERY_QUEUE_NAME,
      async (job) => {
        await handler(job.data);
      },
      { connection: this.connection as unknown as ConnectionOptions, concurrency },
    );
  }

  async close(): Promise<void> {
    await Promise.all([
      this.searchWorker?.close(),
      this.deliveryWorker?.close(),
      this.searchQueue.close(),
      this.deliveryQueue.close(),
    ]);
    await this.connection.quit();
  }
}
