import { describe, expect, it } from "vitest";
import { runDemo } from "../src/demo.js";

describe("offline demo (mailpact-mcp demo)", () => {
  it("runs every step as the spec says, with no network", async () => {
    const lines: string[] = [];
    const r = await runDemo((l) => lines.push(l));
    expect(r.problems).toEqual([]);
    expect(lines.join("\n")).toContain("nothing is sent");
  });
});
