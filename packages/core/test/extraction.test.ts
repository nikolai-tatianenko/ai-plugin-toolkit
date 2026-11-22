import { describe, expect, it } from "vitest";
import { CandidateTypeSchema, EXTRACTION_JSON_SCHEMA } from "../src/index.js";

describe("extraction JSON schema", () => {
  it("requires topic and choice exactly for proposals and decisions", () => {
    const branches = (EXTRACTION_JSON_SCHEMA as any).properties.items.items.anyOf as Array<{ required: string[]; properties: { type: { enum: string[] } } }>;
    expect(branches.flatMap((b) => b.properties.type.enum).sort()).toEqual([...CandidateTypeSchema.options].sort());
    for (const branch of branches) {
      const decides = branch.properties.type.enum.some((type) => type === "proposal" || type === "decision");
      expect(branch.required.includes("topic") && branch.required.includes("choice")).toBe(decides);
    }
  });
});
