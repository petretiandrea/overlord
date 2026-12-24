import assert from "node:assert/strict";
import test from "node:test";
import { linearAppManifestUrl, normalizePublicUrl } from "@overlord/linear";

test("a pasted public address becomes its HTTPS origin", () => {
  for (const [input, origin] of [
    ["https://overlord.example.com", "https://overlord.example.com"],
    ["https://overlord.example.com/", "https://overlord.example.com"],
    ["https://overlord.example.com/linear/webhook", "https://overlord.example.com"],
    ["  overlord.example.com  ", "https://overlord.example.com"],
    ["https://overlord.example.com/app/integrations?tab=linear#x", "https://overlord.example.com"],
    ["https://Overlord.Example.com:8443/x", "https://overlord.example.com:8443"],
  ])
    assert.equal(normalizePublicUrl(input), origin, input);
});

test("an address that cannot work is refused with the reason", () => {
  assert.throws(() => normalizePublicUrl(""), /Enter the public HTTPS address/);
  assert.throws(
    () => normalizePublicUrl("http://overlord.example.com"),
    /must start with https:\/\//,
  );
  assert.throws(
    () => normalizePublicUrl("ftp://overlord.example.com"),
    /must start with https:\/\//,
  );
  assert.throws(
    () => normalizePublicUrl("https://user:pw@overlord.example.com"),
    /user name or password/,
  );
  assert.throws(() => normalizePublicUrl("https://"), /is not an address/);
});

test("the app manifest uses the origin of whatever was pasted", () => {
  const url = new URL(linearAppManifestUrl("overlord.example.com/console"));
  const manifest = JSON.parse(url.searchParams.get("manifest")!) as {
    webhook: { url: string };
    oauth: { redirect_uris: string[] };
  };
  assert.equal(manifest.webhook.url, "https://overlord.example.com/linear/webhook");
  assert.deepEqual(manifest.oauth.redirect_uris, ["https://overlord.example.com/linear/callback"]);
});
