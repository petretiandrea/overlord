import { EnvironmentError } from "@overlord/core/domain";

/**
 * The public address of this Overlord as an HTTPS origin. What people paste is forgiven where the meaning is
 * clear (no scheme, a trailing path or query: only the origin is used) and refused with the reason where it is not
 * (plain http, a login in the address, something that is not an address).
 */
export function normalizePublicUrl(input: string): string {
  const text = input.trim();
  const example = "for example https://overlord.example.com";
  if (!text)
    throw new EnvironmentError(
      "policy_denied",
      `Enter the public HTTPS address of this Overlord, ${example}`,
    );
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : "https://" + text);
  } catch {
    throw new EnvironmentError(
      "policy_denied",
      `"${text}" is not an address. Use the public HTTPS address, ${example}`,
    );
  }
  if (url.protocol !== "https:")
    throw new EnvironmentError(
      "policy_denied",
      `The address must start with https:// (Linear only calls HTTPS addresses), not ${url.protocol}//`,
    );
  if (url.username || url.password)
    throw new EnvironmentError(
      "policy_denied",
      "The address must not contain a user name or password",
    );
  return url.origin;
}

/** Create a Linear Agent app with matching OAuth and webhook routes. */
export function linearAppManifestUrl(baseUrl: string): string {
  const origin = normalizePublicUrl(baseUrl);
  const manifest = {
    $schema: "https://linear.app/.well-known/oauth-app-manifest.schema.json",
    schemaVersion: "1.0.0",
    distribution: "private",
    display: { description: "Development agent orchestrated by Overlord" },
    developer: { name: "Self-hosted" },
    oauth: {
      client_name: "Overlord",
      client_uri: origin,
      redirect_uris: [`${origin}/linear/callback`],
      grant_types: ["authorization_code"],
    },
    webhook: {
      enabled: true,
      url: `${origin}/linear/webhook`,
      resourceTypes: ["AgentSessionEvent", "AppUserNotification", "Issue"],
    },
  };
  const createUrl = new URL("https://linear.app/settings/api/applications/new");
  createUrl.searchParams.set("manifest", JSON.stringify(manifest));
  return createUrl.href;
}
