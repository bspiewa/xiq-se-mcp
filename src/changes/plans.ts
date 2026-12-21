/**
 * Plans waiting for `apply_change`. Kept in memory only, so a restart drops them.
 * A token works once, only for the profile it was planned for, and expires.
 */
import { randomUUID } from "node:crypto";
import type { PreparedChange } from "./actions.js";

export const PLAN_TTL_MS = 10 * 60_000;

interface Plan {
  profile: string;
  change: PreparedChange;
  expiresAt: number;
}

export class PlanStore {
  private readonly plans = new Map<string, Plan>();

  constructor(private readonly now: () => number = Date.now) {}

  add(profile: string, change: PreparedChange): { token: string; expiresAt: number } {
    for (const [token, plan] of this.plans) {
      if (plan.expiresAt <= this.now()) this.plans.delete(token);
    }
    const token = randomUUID();
    const expiresAt = this.now() + PLAN_TTL_MS;
    this.plans.set(token, { profile, change, expiresAt });
    return { token, expiresAt };
  }

  /**
   * Remove and return a plan. It runs synchronously, so two parallel calls with
   * one token cannot both get it (Node runs JavaScript on a single thread).
   */
  take(profile: string, token: string): PreparedChange | undefined {
    const plan = this.plans.get(token);
    if (!plan || plan.profile !== profile) return undefined;
    this.plans.delete(token);
    return plan.expiresAt > this.now() ? plan.change : undefined;
  }
}
