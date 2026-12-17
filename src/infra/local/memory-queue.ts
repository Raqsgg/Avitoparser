import type { DeliveryPayload } from "../../domain/types.js";
import type { QueuePort, SearchCheckJobData } from "../../ports/queue.js";

/**
 * In-process QueuePort implementation for local development & unit tests
 * without requiring an external Redis instance.
 */
export class InMemoryQueue implements QueuePort {
  private searchHandler: ((job: SearchCheckJobData) => Promise<void>) | null = null;
  private deliveryHandler: ((job: DeliveryPayload) => Promise<void>) | null = null;
  private readonly knownJobIds = new Set<string>();
  private readonly knownDeliveryIds = new Set<number>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly inflight = new Set<Promise<void>>();
  private closed = false;

  async enqueueSearchCheck(
    job: SearchCheckJobData,
    opts: { delayMs?: number; jobId?: string } = {},
  ): Promise<void> {
    if (this.closed) return;
    if (opts.jobId && this.knownJobIds.has(opts.jobId)) {
      return;
    }
    if (opts.jobId) this.knownJobIds.add(opts.jobId);

    const run = async () => {
      try {
        if (this.searchHandler && !this.closed) {
          await this.searchHandler(job);
        }
      } finally {
        if (opts.jobId) this.knownJobIds.delete(opts.jobId);
      }
    };

    this.schedule(run, opts.delayMs ?? 0);
  }

  async enqueueDeliveries(jobs: DeliveryPayload[]): Promise<void> {
    if (this.closed) return;
    for (const job of jobs) {
      if (this.knownDeliveryIds.has(job.jobId)) continue;
      this.knownDeliveryIds.add(job.jobId);
      this.schedule(async () => {
        try {
          if (this.deliveryHandler && !this.closed) {
            await this.deliveryHandler(job);
          }
        } finally {
          this.knownDeliveryIds.delete(job.jobId);
        }
      }, 0);
    }
  }

  async startSearchWorker(handler: (job: SearchCheckJobData) => Promise<void>): Promise<void> {
    this.searchHandler = handler;
  }

  async startDeliveryWorker(handler: (job: DeliveryPayload) => Promise<void>): Promise<void> {
    this.deliveryHandler = handler;
  }

  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all([...this.inflight]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
    await this.drain();
  }

  private schedule(task: () => Promise<void>, delayMs: number): void {
    const wrapped = new Promise<void>((resolve) => {
      const execute = () => {
        task()
          .catch(() => undefined)
          .finally(() => resolve());
      };
      if (delayMs > 0) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          execute();
        }, delayMs);
        this.timers.add(timer);
      } else {
        queueMicrotask(execute);
      }
    });
    this.inflight.add(wrapped);
    wrapped.finally(() => this.inflight.delete(wrapped));
  }
}
