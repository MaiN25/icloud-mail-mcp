export class QueueTimeout extends Error {}

/** Caps concurrent holders; later callers wait in order, and give up after `timeoutMs`. */
export class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(
    readonly max: number,
    readonly timeoutMs: number
  ) {
    if (!Number.isInteger(max) || max < 1) throw new Error('Semaphore max must be a positive integer');
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(grant), 1);
        reject(new QueueTimeout(`Waited ${this.timeoutMs} ms for a free slot`));
      }, this.timeoutMs);
      this.waiters.push(grant);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    // Hand the slot straight to the next waiter, so `active` stays the same.
    if (next) next();
    else this.active--;
  }
}
