import { test } from "node:test";
import assert from "node:assert/strict";
import { validateEventSpec, sameField, snapshot } from "../../src/services/mis/scoreEventRules.js";

const good = () => ({
  event_key: "job:12434:v1:design:deadline",
  scope_key: "job:12434",
  user_id: "2ce72b25-e6cd-4eb7-8706-8ad6a76a5818",
  department: "Designer",
  component: "time",
  event_type: "deadline_miss",
  items: 1,
  failure: 0.25,
  event_at: new Date("2026-12-16T06:30:00Z"),
  job_no: 12434,
  version_no: 1,
});

test("a correct event passes", () => {
  assert.doesNotThrow(() => validateEventSpec(good()));
});

test("departments outside the MIS are refused", () => {
  for (const department of ["Admin", "Boss", "Sales", undefined]) {
    assert.throws(() => validateEventSpec({ ...good(), department }), /not scored/);
  }
});

test("failure must stay between 0 and 1, items not negative", () => {
  assert.throws(() => validateEventSpec({ ...good(), failure: 1.01 }), /failure/);
  assert.throws(() => validateEventSpec({ ...good(), failure: -0.1 }), /failure/);
  assert.throws(() => validateEventSpec({ ...good(), failure: "0.5" }), /failure/);
  assert.throws(() => validateEventSpec({ ...good(), items: -1 }), /items/);
  assert.throws(() => validateEventSpec({ ...good(), items: NaN }), /items/);
  assert.doesNotThrow(() => validateEventSpec({ ...good(), failure: 0, items: 0 }));
  assert.doesNotThrow(() => validateEventSpec({ ...good(), failure: 1 }));
});

test("volume is not a ledger component", () => {
  assert.throws(() => validateEventSpec({ ...good(), component: "volume" }), /component/);
});

test("dates must be real dates", () => {
  assert.throws(() => validateEventSpec({ ...good(), event_at: null }), /event_at/);
  assert.throws(() => validateEventSpec({ ...good(), event_at: "2026-12-16" }), /event_at/);
  assert.throws(() => validateEventSpec({ ...good(), event_at: new Date("bad") }), /event_at/);
  assert.throws(() => validateEventSpec({ ...good(), appealable_until: "x" }), /appealable_until/);
});

test("keys and ids are checked", () => {
  assert.throws(() => validateEventSpec({ ...good(), event_key: "" }), /event_key/);
  assert.throws(() => validateEventSpec({ ...good(), event_key: "k".repeat(192) }), /event_key/);
  assert.throws(() => validateEventSpec({ ...good(), user_id: "12" }), /user_id/);
  assert.throws(() => validateEventSpec({ ...good(), job_no: 0 }), /job_no/);
  assert.throws(() => validateEventSpec({ ...good(), version_no: 1.5 }), /version_no/);
  assert.doesNotThrow(() => validateEventSpec({ ...good(), job_no: null, version_no: null }));
});

test("stored values compare equal to new values the way MariaDB returns them", () => {
  assert.ok(sameField("failure", "0.2500", 0.25));
  assert.ok(sameField("items", "1.000", 1));
  assert.ok(sameField("job_no", "12434", 12434));
  assert.ok(!sameField("failure", "0.2500", 0.5));
  // DATETIME keeps whole seconds
  assert.ok(sameField("event_at", new Date("2026-12-16T06:30:00Z"), new Date("2026-12-16T06:30:00.700Z")));
  assert.ok(!sameField("event_at", new Date("2026-12-16T06:30:00Z"), new Date("2026-12-16T06:30:01Z")));
  assert.ok(sameField("appealable_until", null, undefined));
  assert.ok(!sameField("appealable_until", null, new Date()));
  // JSON details: key order does not matter, values do
  assert.ok(sameField("details", { a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }));
  assert.ok(!sameField("details", { a: 1 }, { a: 2 }));
  assert.ok(sameField("details", null, undefined));
});

test("snapshot stores numbers as numbers and dates as ISO text", () => {
  const s = snapshot({ ...good(), failure: "0.2500", items: "1.000", job_no: "12434", status: "active" });
  assert.equal(s.failure, 0.25);
  assert.equal(s.items, 1);
  assert.equal(s.job_no, 12434);
  assert.equal(s.event_at, "2026-12-16T06:30:00.000Z");
  assert.equal(s.appeal_ref_id, null);
});