import crypto from 'node:crypto';
import type { MonitorType } from '../shared/types';

export interface RunnerJob {
  id: string;
  monitorId: string;
  locationId: string;
  type: MonitorType;
  name: string;
  config: Record<string, unknown>;
  timeoutMs: number;
  enqueuedAt: number;
}

interface Waiter {
  max: number;
  resolve: (jobs: RunnerJob[]) => void;
  timer: NodeJS.Timeout;
}

/**
 * In-memory work queue for private locations. Runners long-poll for jobs; results must reference a
 * job leased to the same location, so a runner token cannot inject results for arbitrary monitors.
 */
export class RunnerQueue {
  private queues = new Map<string, RunnerJob[]>();
  private waiters = new Map<string, Waiter[]>();
  private leased = new Map<string, { job: RunnerJob; leasedAt: number }>();

  enqueue(locationId: string, job: Omit<RunnerJob, 'id' | 'enqueuedAt' | 'locationId'>): boolean {
    if (this.has(locationId, job.monitorId)) return false;
    const full: RunnerJob = { ...job, locationId, id: crypto.randomUUID(), enqueuedAt: Date.now() };
    const waiters = this.waiters.get(locationId);
    const waiter = waiters?.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      this.lease([full]);
      waiter.resolve([full]);
      return true;
    }
    const q = this.queues.get(locationId) ?? [];
    q.push(full);
    this.queues.set(locationId, q);
    return true;
  }

  has(locationId: string, monitorId: string): boolean {
    if (this.queues.get(locationId)?.some((j) => j.monitorId === monitorId)) return true;
    for (const { job } of this.leased.values()) if (job.locationId === locationId && job.monitorId === monitorId) return true;
    return false;
  }

  poll(locationId: string, max: number, waitMs: number, signal?: AbortSignal): Promise<RunnerJob[]> {
    const q = this.queues.get(locationId);
    if (q?.length) {
      const jobs = q.splice(0, Math.max(1, max));
      this.lease(jobs);
      return Promise.resolve(jobs);
    }
    if (waitMs <= 0) return Promise.resolve([]);
    return new Promise((resolve) => {
      const list = this.waiters.get(locationId) ?? [];
      const waiter: Waiter = {
        max,
        resolve,
        timer: setTimeout(() => {
          this.removeWaiter(locationId, waiter);
          resolve([]);
        }, waitMs),
      };
      list.push(waiter);
      this.waiters.set(locationId, list);
      signal?.addEventListener('abort', () => {
        clearTimeout(waiter.timer);
        this.removeWaiter(locationId, waiter);
        resolve([]);
      });
    });
  }

  /** Whether a job is currently leased to this location (its runner may upload artifacts for it). */
  leasedTo(locationId: string, jobId: string): boolean {
    return this.leased.get(jobId)?.job.locationId === locationId;
  }

  /** Marks a leased job complete; returns it only if it was leased to this location. */
  complete(locationId: string, jobId: string): RunnerJob | null {
    const lease = this.leased.get(jobId);
    if (!lease || lease.job.locationId !== locationId) return null;
    this.leased.delete(jobId);
    return lease.job;
  }

  size(locationId?: string): number {
    if (locationId) return this.queues.get(locationId)?.length ?? 0;
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  leasedCount(locationId?: string): number {
    let n = 0;
    for (const { job } of this.leased.values()) if (!locationId || job.locationId === locationId) n++;
    return n;
  }

  /** Drops queued jobs nobody picked up and leases that never reported back. */
  expire(now = Date.now(), queuedMaxAgeMs = 5 * 60_000): number {
    let dropped = 0;
    for (const [loc, q] of this.queues) {
      const keep = q.filter((j) => now - j.enqueuedAt < queuedMaxAgeMs);
      dropped += q.length - keep.length;
      this.queues.set(loc, keep);
    }
    for (const [id, lease] of this.leased) {
      if (now - lease.leasedAt > lease.job.timeoutMs + 120_000) {
        this.leased.delete(id);
        dropped++;
      }
    }
    return dropped;
  }

  close(): void {
    for (const list of this.waiters.values()) {
      for (const w of list) {
        clearTimeout(w.timer);
        w.resolve([]);
      }
    }
    this.waiters.clear();
  }

  private lease(jobs: RunnerJob[]) {
    const now = Date.now();
    for (const job of jobs) this.leased.set(job.id, { job, leasedAt: now });
  }

  private removeWaiter(locationId: string, waiter: Waiter) {
    const list = this.waiters.get(locationId);
    if (!list) return;
    const i = list.indexOf(waiter);
    if (i >= 0) list.splice(i, 1);
  }
}
