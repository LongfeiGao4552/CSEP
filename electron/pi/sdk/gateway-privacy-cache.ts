// Process-local projection plans. Keys are task-bound MACs. No message text, alias or reverse map.
export { CLIENT_PRIVACY_TYPES as privacyKinds } from '../../../src/shared/ipc';
import type { ClientPrivacyType } from '../../../src/shared/ipc';
export type Kind = ClientPrivacyType;
export type ProjectionPlan = {
  spans: Array<{ start: number; length: number; kind: Kind; numeric: boolean }>;
  review: Record<Kind, number>;
  visited: number;
  tables: number;
  sheets: number;
  replaced: number;
};
type Stored = { plan: ProjectionPlan; weight: number; at: number };
type Bucket = { entries: Map<string, Stored>; weight: number; at: number };

// Weights are conservative estimates, not a bound on the JS heap. Also cap object counts.
export class PrivacyProjectionCache {
  private readonly tasks = new Map<string, Bucket>();
  private weight = 0;
  private readonly ttl: number;
  private readonly perTask: number;
  private readonly total: number;
  constructor(ttl = 15 * 60_000, perTask = 2 * 1024 * 1024, total = 64 * 1024 * 1024) {
    this.ttl = ttl;
    this.perTask = perTask;
    this.total = total;
  }

  private bucket(task: string, now: number) {
    for (const [key, bucket] of this.tasks) {
      if (now >= bucket.at && now - bucket.at < this.ttl) break;
      this.drop(key);
    }
    const bucket = this.tasks.get(task);
    if (!bucket) return;
    if (now < bucket.at || now - bucket.at >= this.ttl) {
      this.drop(task);
      return;
    }
    bucket.at = now;
    this.tasks.delete(task);
    this.tasks.set(task, bucket);
    return bucket;
  }

  get(task: string, key: string) {
    const now = Date.now();
    const bucket = this.bucket(task, now);
    const item = bucket?.entries.get(key);
    if (!bucket || !item) return;
    this.remove(bucket, key, item);
    if (now < item.at || now - item.at >= this.ttl) return;
    item.at = now;
    this.insert(bucket, key, item);
    return item.plan;
  }

  set(task: string, key: string, plan: ProjectionPlan) {
    const weight = 1024 + 128 * plan.spans.length;
    if (weight > this.perTask || weight > this.total) return;
    const now = Date.now();
    let bucket = this.bucket(task, now);
    if (!bucket) {
      bucket = { entries: new Map(), weight: 0, at: now };
      this.tasks.set(task, bucket);
    }
    const previous = bucket.entries.get(key);
    if (previous) this.remove(bucket, key, previous);
    this.insert(bucket, key, { plan, weight, at: now });
    for (const [id, item] of bucket.entries) {
      if (bucket.weight <= this.perTask && bucket.entries.size <= 2048) break;
      this.remove(bucket, id, item);
    }
    for (const id of this.tasks.keys()) {
      if (this.weight <= this.total && this.tasks.size <= 2048) break;
      this.drop(id);
    }
  }

  private insert(bucket: Bucket, key: string, item: Stored) {
    bucket.entries.set(key, item);
    bucket.weight += item.weight;
    this.weight += item.weight;
  }

  private remove(bucket: Bucket, key: string, item: Stored) {
    bucket.entries.delete(key);
    bucket.weight -= item.weight;
    this.weight -= item.weight;
  }

  drop(task: string) {
    this.weight -= this.tasks.get(task)?.weight ?? 0;
    this.tasks.delete(task);
  }
}
