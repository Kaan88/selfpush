import { test } from "node:test";
import assert from "node:assert/strict";
import { thumbUrl } from "../src/thumbs.ts";

test("thumbUrl only accepts a small base64 JPEG", () => {
  assert.equal(thumbUrl("/9j/4AAQSkZJRgABAQ=="), "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==");
  assert.equal(thumbUrl(undefined), undefined);
  assert.equal(thumbUrl("iVBORw0KGgo="), undefined, "not a JPEG");
  assert.equal(thumbUrl("/9j/\"><script>"), undefined, "not base64");
  assert.equal(thumbUrl("/9j/" + "A".repeat(40_000)), undefined, "too big");
});
