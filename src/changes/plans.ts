/**
 * Plans waiting for `apply_change`. Kept in memory only, so a restart drops them.
 * A token works once, only for the profile it was planned for, and expires.
 */
import { randomUUID } from "node:crypto";
import type { NbiClient } from "../nbi/client.js";

/** A change that has been checked against the instance and is ready to be sent. */
export interface PreparedChange {
  summary: string;
  warnings: string[];
  /** State read before the change, shown to the user. */
  current: unknown;
  mutation: string;
  variables: Record<string, unknown>;
  /** Where the mutation's `{ status message … }` is in the response. */
  resultPath: [area: string, field: string];
  /** Several steps instead of one mutation (ids are known only after earlier steps). */
  run?: (client: NbiClient) => Promise<{ status: string; message: string; results: unknown }>;
  /** Said after a successful apply, e.g. what still has to be done by hand. */
  followUp?: string;
  /** Written by the model, not built from the closed list: checked again at apply time. */
  custom?: boolean;
}

export class ChangeRefused extends Error {
  override name = "ChangeRefused";
}

export const OUTPUT = "status message errorCode";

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
