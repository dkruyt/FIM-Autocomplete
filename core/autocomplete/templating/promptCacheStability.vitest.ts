import { describe, expect, it } from "vitest";

import { AutocompleteSnippetType } from "../snippets/types";
import { alignTopPrunedPrefix } from "../util/HelperVars";
import { orderSnippetsForPromptCache } from "./filtering";

describe("orderSnippetsForPromptCache", () => {
  it("places stable context first, semi-volatile middle, and diagnostics last", () => {
    const diag = {
      key: "diagnostics" as const,
      snippet: {
        type: AutocompleteSnippetType.Diagnostics as const,
        content: "Diagnostics:\nLine 10: expected ';'",
      },
    };
    const openedB = {
      key: "recentlyOpenedFiles" as const,
      snippet: {
        type: AutocompleteSnippetType.Code as const,
        filepath: "file:///src/b.c",
        content: "int b() { return 2; }",
      },
    };
    const openedA = {
      key: "recentlyOpenedFiles" as const,
      snippet: {
        type: AutocompleteSnippetType.Code as const,
        filepath: "file:///src/a.c",
        content: "int a() { return 1; }",
      },
    };
    const edited = {
      key: "recentlyEditedRanges" as const,
      snippet: {
        type: AutocompleteSnippetType.Code as const,
        filepath: "file:///src/c.c",
        content: "int c() { return 3; }",
      },
    };

    const ordered1 = orderSnippetsForPromptCache([
      diag,
      openedB,
      openedA,
      edited,
    ]);
    const ordered2 = orderSnippetsForPromptCache([
      openedA,
      edited,
      openedB,
      diag,
    ]);

    expect(ordered1).toEqual([
      openedA.snippet,
      openedB.snippet,
      edited.snippet,
      diag.snippet,
    ]);
    // Order is invariant to tab MRU flips
    expect(ordered2).toEqual(ordered1);
  });
});

describe("alignTopPrunedPrefix", () => {
  it("keeps the starting line pinned across consecutive line additions inside a block", () => {
    const baseLines = Array.from({ length: 120 }, (_, i) => `line_${i}`);
    const full1 = baseLines.join("\n");
    const pruned1 = baseLines.slice(45).join("\n"); // startLine = 45 -> aligns to 64
    const aligned1 = alignTopPrunedPrefix(full1, pruned1, 32);

    const extraLines = [...baseLines, "new_1", "new_2", "new_3"];
    const full2 = extraLines.join("\n");
    const pruned2 = extraLines.slice(48).join("\n"); // startLine = 48 -> still aligns to 64
    const aligned2 = alignTopPrunedPrefix(full2, pruned2, 32);

    expect(aligned1.split("\n")[0]).toBe("line_64");
    expect(aligned2.split("\n")[0]).toBe("line_64");
    expect(aligned2.startsWith(aligned1)).toBe(true);
  });

  it("returns unpruned prefix unchanged", () => {
    const text = "a\nb\nc";
    expect(alignTopPrunedPrefix(text, text, 32)).toBe(text);
  });
});
