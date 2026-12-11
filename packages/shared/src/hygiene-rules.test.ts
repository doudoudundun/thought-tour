import { expect, it } from "vitest";
import { hasSecretPathSegment, isSecretPathSegment } from "./hygiene-rules.js";

it("matches sensitive segments across Windows and repository-relative paths", () => {
  for (const segment of [
    ".git", ".dsh", ".thought-tour", ".CLauDe", ".codex", ".gemini", ".ssh", ".aws", ".gnupg",
    ".npmrc", ".netrc", ".env-local", "credentials_backup", ".credentials.yaml", "secrets.json",
    "secret.toml", "id_rsa", "id_ed25519-old", "id_ecdsa.pub", "id_dsa.bak",
    "identity.pem", "identity.key", "identity.p12", "identity.pfx", "secrets.json. "
  ]) {
    expect(isSecretPathSegment(segment), segment).toBe(true);
    expect(hasSecretPathSegment("D:\\repo\\" + segment + "\\nested.txt"), segment).toBe(true);
  }
  for (const path of ["src/environment.ts", "src/.gitignore", "docs/secrets-guide.md", "src/settings.json"]) {
    expect(hasSecretPathSegment(path), path).toBe(false);
  }
});
