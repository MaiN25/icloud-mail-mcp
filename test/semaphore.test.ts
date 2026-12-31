import { describe, expect, it } from 'vitest';
import { QueueTimeout, Semaphore } from '../src/semaphore.js';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
};

describe('Semaphore', () => {
  it('refuses a max below 1 or a fraction', () => {
    expect(() => new Semaphore(0, 10)).toThrow(/positive integer/);
    expect(() => new Semaphore(1.5, 10)).toThrow(/positive integer/);
    expect(new Semaphore(1, 10).max).toBe(1);
  });

  it('runs at most `max` at once and hands slots over in order', async () => {
    const sem = new Semaphore(2, 5_000);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const gates = [0, 1, 2, 3, 4].map(() => deferred());
    const jobs = gates.map((gate, i) =>
      sem.run(async () => {
        running++;
        peak = Math.max(peak, running);
        order.push(i);
        await gate.promise;
        running--;
        return i;
      })
    );
    await new Promise(r => setTimeout(r, 10));
    expect(order).toEqual([0, 1]);
    gates.forEach(g => g.resolve());
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4]);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('frees the slot when the job throws', async () => {
    const sem = new Semaphore(1, 1_000);
    await expect(sem.run(() => Promise.reject(new Error('nope')))).rejects.toThrow('nope');
    await expect(sem.run(async () => 'next')).resolves.toBe('next');
  });

  it('times out a queued wait, and the timed-out waiter never runs', async () => {
    const sem = new Semaphore(1, 50);
    const gate = deferred();
    const holder = sem.run(() => gate.promise);
    let ran = false;
    const start = Date.now();
    const waiting = sem.run(async () => {
      ran = true;
    });
    await expect(waiting).rejects.toBeInstanceOf(QueueTimeout);
    await expect(waiting).rejects.toThrow('Waited 50 ms for a free slot');
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);
    // A later waiter queued behind the timed-out one still gets the slot.
    const later = sem.run(async () => 'later');
    gate.resolve();
    await holder;
    await expect(later).resolves.toBe('later');
    expect(ran).toBe(false);
  });

  it('a waiter that got the slot is not timed out later', async () => {
    const sem = new Semaphore(1, 100);
    const first = deferred();
    const holder = sem.run(() => first.promise);
    const second = deferred();
    const b = sem.run(() => second.promise);
    first.resolve();
    await holder;
    // b holds the slot now; c queues behind it, with a deadline after b's old one.
    await new Promise(r => setTimeout(r, 60));
    const c = sem.run(async () => 'c');
    // Past b's old 100 ms deadline: a stale timer would have dropped c from the queue.
    await new Promise(r => setTimeout(r, 50));
    second.resolve();
    await b;
    await expect(c).resolves.toBe('c');
  });

  it('removes only the waiter that timed out', async () => {
    const sem = new Semaphore(1, 300);
    const gate = deferred();
    const holder = sem.run(() => gate.promise);
    const a = sem.run(async () => 'a');
    await new Promise(r => setTimeout(r, 150));
    const b = sem.run(async () => 'b');
    await expect(a).rejects.toBeInstanceOf(QueueTimeout);
    // b has waited about 150 of its 300 ms; freeing the slot now must reach b, not the removed a.
    gate.resolve();
    await holder;
    await expect(b).resolves.toBe('b');
  });
});
