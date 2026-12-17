/**
 * Profile secrets (client secret or password) in the operating system's
 * credential store: Keychain (macOS), Credential Manager (Windows),
 * Secret Service (Linux). They are never written to the profiles file.
 */
export interface SecretStore {
  get(profile: string): Promise<string | undefined>;
  set(profile: string, secret: string): Promise<void>;
  delete(profile: string): Promise<void>;
}

const SERVICE = "xiq-se-mcp";

export class KeychainSecretStore implements SecretStore {
  async get(profile: string): Promise<string | undefined> {
    return (await (await this.entry(profile)).getPassword()) ?? undefined;
  }

  async set(profile: string, secret: string): Promise<void> {
    await (await this.entry(profile)).setPassword(secret);
  }

  async delete(profile: string): Promise<void> {
    await (await this.entry(profile)).deleteCredential();
  }

  private async entry(profile: string) {
    // `import()` loads the native module on first use (like an import inside a
    // Python function), so running from environment variables does not need it.
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return new AsyncEntry(SERVICE, profile);
  }
}
