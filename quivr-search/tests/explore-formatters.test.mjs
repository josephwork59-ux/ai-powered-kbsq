import assert from "node:assert/strict";
import test from "node:test";
import {
  ageLabel,
  countLabel,
  estimateLabel,
  formatTimingDetail,
  imageFactRows,
  periodLabel,
  rangeLabel,
  shortPeriod,
  sizeLabel,
  valueLabel,
} from "../src/lib/explore.ts";

test("explore.ts formatters preserve exact French locale outputs without per-call Intl allocations", () => {
  const olderAsOf = "2026-05-01T12:00:00Z";
  const isoInstant = "2026-05-01T18:30:00Z";
  // Reference outputs for local-timezone helpers, captured before instrumentation.
  const expectedOldAge = `on ${new Date(olderAsOf).toLocaleDateString("en-GB")}`;
  const expectedIsoDateTime = new Date(isoInstant).toLocaleString("en-GB", {
    dateStyle: "long",
    timeStyle: "short",
  });

  const origDateTimeFormat = Intl.DateTimeFormat;
  const origNumberFormat = Intl.NumberFormat;
  const origToLocaleDateString = Date.prototype.toLocaleDateString;
  const origToLocaleString = Date.prototype.toLocaleString;
  const origNumberToLocaleString = Number.prototype.toLocaleString;

  let intlAllocations = 0;
  let toLocaleCalls = 0;

  Intl.DateTimeFormat = new Proxy(origDateTimeFormat, {
    construct(target, args, newTarget) {
      intlAllocations++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  Intl.NumberFormat = new Proxy(origNumberFormat, {
    construct(target, args, newTarget) {
      intlAllocations++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  Date.prototype.toLocaleDateString = function (...args) {
    toLocaleCalls++;
    return origToLocaleDateString.apply(this, args);
  };
  Date.prototype.toLocaleString = function (...args) {
    toLocaleCalls++;
    return origToLocaleString.apply(this, args);
  };
  Number.prototype.toLocaleString = function (...args) {
    toLocaleCalls++;
    return origNumberToLocaleString.apply(this, args);
  };

  try {
    assert.equal(periodLabel("2026"), "2026");
    assert.equal(periodLabel("2026-10"), "October 2026");
    assert.equal(periodLabel("2026-10-05"), "5 October 2026");

    assert.equal(shortPeriod("2026"), "2026");
    assert.equal(shortPeriod("2026-10"), "Oct 2026");
    assert.equal(shortPeriod("2026-10", false), "Oct");
    assert.equal(shortPeriod("2026-10-05"), "5 Oct 2026");
    assert.equal(shortPeriod("2026-10-05", false), "5 Oct");

    assert.equal(rangeLabel({ from: "2026-10-05", to: "2026-10-05" }), "5 Oct 2026");
    assert.equal(rangeLabel({ from: "2026-10-03", to: "2026-10-05" }), "3 – 5 Oct 2026");
    assert.equal(rangeLabel({ from: "2026-09", to: "2026-10" }), "Sept – Oct 2026");
    assert.equal(rangeLabel({ from: "2025-12", to: "2026-01" }), "Dec 2025 – Jan 2026");

    assert.equal(countLabel(12400), "12,400");
    assert.equal(estimateLabel(12400, true), "≈ 12,400");
    assert.equal(estimateLabel(42, false), "42");

    const now = Date.parse("2026-05-03T12:00:00Z");
    assert.equal(ageLabel("not-a-date", now), "");
    assert.equal(ageLabel("2026-05-03T11:59:30Z", now), "just now");
    assert.equal(ageLabel("2026-05-03T11:56:00Z", now), "4 min ago");
    assert.equal(ageLabel("2026-05-03T10:00:00Z", now), "2 h ago");
    assert.equal(ageLabel(olderAsOf, now), expectedOldAge);

    assert.equal(valueLabel(true), "Yes");
    assert.equal(valueLabel(false), "No");
    assert.equal(valueLabel("fr", "string", "metadata.language"), "French");
    assert.equal(valueLabel("2026-10", "datetime"), "October 2026");
    assert.equal(valueLabel(isoInstant, "datetime"), expectedIsoDateTime);

    assert.equal(sizeLabel(512), "512 B");
    assert.equal(sizeLabel(12700), "12.4 KB");
    assert.equal(sizeLabel(2 * 1024 * 1024), "2 MB");

    const facts = Object.fromEntries(
      imageFactRows({
        width: 1600,
        height: 1200,
        exposure: { focal_length_mm: 50, f_number: 2.8, exposure_time_s: 1.25, iso: 400 },
      }),
    );
    assert.equal(facts.Dimensions, "1,600 × 1,200 px");
    assert.equal(facts.Exposure, "50 mm · f/2.8 · 1.25 s · ISO 400");
    assert.equal(formatTimingDetail({ routing: 1.5, encode: 4.2 }), "routing: 1.5 ms · encode: 4.2 ms");

    assert.equal(intlAllocations, 0, "expected zero per-call Intl formatter allocations");
    assert.equal(toLocaleCalls, 0, "expected zero per-call toLocale* calls");
  } finally {
    Intl.DateTimeFormat = origDateTimeFormat;
    Intl.NumberFormat = origNumberFormat;
    Date.prototype.toLocaleDateString = origToLocaleDateString;
    Date.prototype.toLocaleString = origToLocaleString;
    Number.prototype.toLocaleString = origNumberToLocaleString;
  }
});
