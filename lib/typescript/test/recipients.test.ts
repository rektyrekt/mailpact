import { describe, expect, it } from "vitest";
import { isAllowedRecipient, normalizeAllowEntry, normalizeAllowList, recipientsNeedingApproval } from "../src/index.js";

describe("allowed-recipients entries", () => {
  it("cleans addresses and the three domain spellings", () => {
    expect(normalizeAllowEntry(" Sam@SmallFirm.example ")).toBe("sam@smallfirm.example");
    for (const e of ["@acme.example", "*@acme.example", "acme.example", "ACME.example"]) expect(normalizeAllowEntry(e), e).toBe("@acme.example");
  });

  it("refuses things that are not an address or a domain", () => {
    for (const e of ["", "*", "*.acme.example", "acme", "a b@c.example", "sam@", "sam@-bad.example", "x@y@z.example", "..a@b.example"]) expect(normalizeAllowEntry(e), e).toBeNull();
  });

  it("dedupes, reports invalid entries and the 50 limit", () => {
    const r = normalizeAllowList(["acme.example", "*@ACME.example", "nope", "sam@b.example"]);
    expect(r).toEqual({ allow: ["@acme.example", "sam@b.example"], invalid: ["nope"], tooMany: false });
    expect(normalizeAllowList(Array.from({ length: 51 }, (_, i) => `p${i}@a.example`)).tooMany).toBe(true);
  });

  it("matches an exact address or the exact domain, never subdomains", () => {
    const allow = ["@acme.example", "sam@b.example"];
    expect(isAllowedRecipient("Anyone@ACME.example", allow)).toBe(true);
    expect(isAllowedRecipient("sam@b.example", allow)).toBe(true);
    expect(isAllowedRecipient("pat@b.example", allow)).toBe(false);
    expect(isAllowedRecipient("x@eu.acme.example", allow)).toBe(false);
    expect(isAllowedRecipient("x@acme.example.evil", allow)).toBe(false);
  });
});

describe("new-recipient hold", () => {
  const owners = ["dana@gmail.example", "helper+owner@carrierbots.example"];
  const known = new Set(["old@friend.example"]);
  const isKnown = (a: string) => known.has(a);

  it("holds nothing when the hold is off", () => {
    expect(recipientsNeedingApproval(["x@y.example"], { hold: false })).toEqual([]);
  });

  it('"all" mode holds everyone except owners and allowed recipients, even known ones', () => {
    const rules = { hold: true, mode: "all" as const, allow: ["@acme.example"], owners };
    expect(recipientsNeedingApproval(["Dana@gmail.example", "helper+owner@carrierbots.example", "a@acme.example"], rules, { isKnown })).toEqual([]);
    expect(recipientsNeedingApproval(["old@friend.example", "a@acme.example"], rules, { isKnown })).toEqual(["old@friend.example"]);
  });

  it('"new_recipients" mode only holds people this agent never sent to', () => {
    const rules = { hold: true, mode: "new_recipients" as const, owners };
    expect(recipientsNeedingApproval(["old@friend.example"], rules, { isKnown })).toEqual([]);
    expect(recipientsNeedingApproval(["old@friend.example", "New@Person.example", "new@person.example"], rules, { isKnown })).toEqual(["new@person.example"]);
    // Without a contacts store, everyone counts as new.
    expect(recipientsNeedingApproval(["old@friend.example"], rules)).toEqual(["old@friend.example"]);
  });
});
