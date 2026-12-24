import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAuthorized, tokensEqual } from "../src/auth.js";

describe("auth", () => {
  it("accepts matching bearer tokens", () => {
    assert.equal(
      isAuthorized({ authorization: "Bearer secret-token" }, "secret-token"),
      true,
    );
  });

  it("rejects missing or different tokens", () => {
    assert.equal(isAuthorized({}, "secret-token"), false);
    assert.equal(
      isAuthorized({ authorization: "Bearer other-token" }, "secret-token"),
      false,
    );
    assert.equal(tokensEqual("abc", "abcd"), false);
  });
});
