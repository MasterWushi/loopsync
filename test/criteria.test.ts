import { describe, expect, it } from "vitest";
import { parseAcceptanceCriteria } from "../src/verify/criteria.js";

describe("acceptance criteria", () => {
  it("parses AC ids from the start-generated SPEC.md format", () => {
    const spec = [
      "# Add thing",
      "",
      "## Context",
      "",
      "1. **AC-9** — not in the criteria section",
      "",
      "## Acceptance Criteria",
      "",
      "1. **AC-1** — First criterion",
      "2. **AC-2** — Second criterion",
      "",
      "## Notes",
      "",
      "- Not a criterion",
    ].join("\n");
    expect(parseAcceptanceCriteria(spec)).toEqual([
      { id: "AC-1", text: "First criterion" },
      { id: "AC-2", text: "Second criterion" },
    ]);
  });

  it("falls back to numbered and bulleted items as AC-1..AC-n", () => {
    const spec = [
      "## Acceptance Criteria",
      "",
      "- First thing",
      "- [ ] Second thing",
      "1. Third thing",
    ].join("\n");
    expect(parseAcceptanceCriteria(spec)).toEqual([
      { id: "AC-1", text: "First thing" },
      { id: "AC-2", text: "Second thing" },
      { id: "AC-3", text: "Third thing" },
    ]);
  });

  it("returns no criteria when the section is absent", () => {
    expect(parseAcceptanceCriteria("# Title\n\n## Context\n\n- thing\n")).toEqual([]);
  });
});
