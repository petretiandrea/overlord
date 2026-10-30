/** Create a Linear Agent app with matching OAuth and webhook routes. */
export function linearAppManifestUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Public URL must be an HTTPS origin");
  if (url.pathname !== "/") throw new Error("Public URL must be an HTTPS origin");

  const origin = url.origin;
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
      resourceTypes: ["AgentSessionEvent", "AppUserNotification"],
    },
  };
  const createUrl = new URL("https://linear.app/settings/api/applications/new");
  createUrl.searchParams.set("manifest", JSON.stringify(manifest));
  return createUrl.href;
}
