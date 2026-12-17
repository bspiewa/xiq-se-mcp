import { z } from "zod";
import type { Instances } from "../instances.js";

/**
 * The `profile` input shared by every tool. The allowed names are part of the
 * tool schema, so the model sees them and a wrong name is rejected up front.
 * It is always required: there is deliberately no default or "current" profile.
 */
export function profileParam(instances: Instances) {
  return z.enum(instances.names()).describe("Profile (XIQ-SE instance) to use");
}
