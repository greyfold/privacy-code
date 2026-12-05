import { assert, describe, it } from "@effect/vitest";

import { applyEdit } from "./tools.ts";

describe("applyEdit", () => {
  it("replaces exactly one match, every match on request, and refuses the rest", () => {
    const source = "a = 1\nb = 1\n";
    assert.strictEqual(applyEdit(source, "a = 1", "a = 2", false), "a = 2\nb = 1\n");
    assert.strictEqual(applyEdit(source, "= 1", "= 3", true), "a = 3\nb = 3\n");
    // `$&` in the replacement is literal text, not a regex back-reference.
    assert.strictEqual(applyEdit(source, "a = 1", "a = '$&'", false), "a = '$&'\nb = 1\n");
    assert.match(errorOf(applyEdit(source, "= 1", "= 3", false)), /appears 2 times/);
    assert.match(errorOf(applyEdit(source, "c = 1", "c = 2", false)), /not found/);
    assert.match(errorOf(applyEdit(source, "", "x", false)), /empty/);
  });
});

const errorOf = (result: ReturnType<typeof applyEdit>) =>
  typeof result === "string" ? "" : result.error;
