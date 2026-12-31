import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { sha256Hex } from "@overlord/core/domain";

test("the domain SHA-256 gives the same digest as node:crypto", () => {
  const inputs = [
    "",
    "abc",
    "r1\u0000Ship the login page\u0001r2\u0000Keep sessions",
    "è più già ✓ 🚀",
    ...[55, 56, 63, 64, 65, 119, 120, 1000].map((n) => "x".repeat(n)),
  ];
  for (const input of inputs)
    assert.equal(sha256Hex(input), createHash("sha256").update(input).digest("hex"), input);
});
