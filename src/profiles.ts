/**
 * Connection profiles: one named profile per XIQ-SE instance, stored in a JSON
 * file without secrets (those live in the OS credential store, see secrets.ts).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ConfigError, expandPath, loadConfig, type Config } from "./config.js";
import type { SecretStore } from "./secrets.js";

/** Lowercase only: names become file names, and macOS/Windows ignore case there. */
export const ProfileNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "use lowercase letters, digits, '.', '_' or '-'");

const common = {
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(8443),
  tlsVerify: z.boolean().default(false),
  caCert: z.string().optional(),
  enableWrites: z.boolean().default(false),
  customMutations: z.boolean().default(false),
};

/** `strictObject` rejects unknown keys, so a secret pasted into the file is an error. */
const ProfileSchema = z.discriminatedUnion("auth", [
  z.strictObject({ auth: z.literal("oauth"), clientId: z.string().min(1), ...common }),
  z.strictObject({ auth: z.literal("basic"), username: z.string().min(1), ...common }),
]);

const FileSchema = z.strictObject({ profiles: z.record(ProfileNameSchema, ProfileSchema) });

export type Profile = z.infer<typeof ProfileSchema>;

function describe(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

export function parseProfile(name: string, value: unknown): Profile {
  const validName = ProfileNameSchema.safeParse(name);
  if (!validName.success) {
    throw new ConfigError(`Invalid profile name "${name}": ${describe(validName.error)}`);
  }
  const profile = ProfileSchema.safeParse(value);
  if (!profile.success) {
    throw new ConfigError(`Invalid profile "${name}": ${describe(profile.error)}`);
  }
  return profile.data;
}

export function profilesPath(env: Record<string, string | undefined> = process.env): string {
  return expandPath(env.XIQSE_PROFILES_FILE || join(homedir(), ".xiq-se-mcp", "profiles.json"));
}

/** Version 0.2.0 and older wrote these settings; nothing used them. */
function dropRemovedSettings(json: unknown): unknown {
  const file = json as { profiles?: Record<string, Record<string, unknown> | null> } | null;
  for (const profile of Object.values(file?.profiles ?? {})) {
    delete profile?.outputDir;
    delete profile?.readOnlyWorkflows;
  }
  return json;
}

/** Read all profiles; a missing file means there are none yet. */
export function readProfiles(path: string): Map<string, Profile> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new ConfigError(`Cannot read ${path}: ${(err as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = FileSchema.safeParse(dropRemovedSettings(json));
  if (!parsed.success) throw new ConfigError(`Invalid ${path}: ${describe(parsed.error)}`);
  return new Map(Object.entries(parsed.data.profiles));
}

export function writeProfiles(path: string, profiles: Map<string, Profile>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Write a temporary file and rename it, so a crash cannot leave half a file.
  const temporary = `${path}.${process.pid}.tmp`;
  const content = JSON.stringify({ profiles: Object.fromEntries(profiles) }, null, 2) + "\n";
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Combine a profile and its secret into the same `Config` that env vars produce. */
export function profileConfig(
  name: string,
  profile: Profile,
  secret: string,
  env: Record<string, string | undefined> = process.env,
): Config {
  const credentials =
    profile.auth === "oauth"
      ? { XIQSE_CLIENT_ID: profile.clientId, XIQSE_CLIENT_SECRET: secret }
      : { XIQSE_USERNAME: profile.username, XIQSE_PASSWORD: secret };
  return loadConfig({
    XIQSE_HOST: profile.host,
    XIQSE_PORT: String(profile.port),
    XIQSE_LABEL: name,
    XIQSE_AUTH: profile.auth,
    ...credentials,
    XIQSE_TLS_VERIFY: String(profile.tlsVerify),
    XIQSE_CA_CERT: profile.caCert,
    XIQSE_ENABLE_WRITES: String(profile.enableWrites),
    XIQSE_CUSTOM_MUTATIONS: String(profile.customMutations),
    // Process-wide settings still come from the environment.
    XIQSE_LOG_LEVEL: env.XIQSE_LOG_LEVEL,
    XIQSE_TIMEOUT_MS: env.XIQSE_TIMEOUT_MS,
  });
}

export async function loadProfileConfig(
  name: string,
  profile: Profile,
  secrets: SecretStore,
): Promise<Config> {
  let secret: string | undefined;
  try {
    secret = await secrets.get(name);
  } catch (err) {
    throw new ConfigError(
      `Cannot read the secret from the system credential store: ${(err as Error).message}`,
    );
  }
  if (!secret) {
    throw new ConfigError(
      `No secret stored for profile "${name}". Run: xiq-se-mcp profile add ${name} --replace ...`,
    );
  }
  return profileConfig(name, profile, secret);
}
