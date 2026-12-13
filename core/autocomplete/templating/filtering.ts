import { countTokens } from "../../llm/countTokens";
import { SnippetPayload } from "../snippets";
import {
  AutocompleteCodeSnippet,
  AutocompleteSnippet,
  AutocompleteSnippetType,
  AutocompleteStaticSnippet,
} from "../snippets/types";
import { getSymbolsForSnippet } from "../context/ranking";
import { HelperVars } from "../util/HelperVars";
import { formatOpenedFilesContext } from "./formatOpenedFilesContext";

import { isValidSnippet } from "./validation";

const getRemainingTokenCount = (helper: HelperVars): number => {
  const tokenCount = countTokens(helper.prunedCaretWindow, helper.modelName);

  return helper.options.maxPromptTokens - tokenCount;
};

const TOKEN_BUFFER = 10; // We may need extra tokens for snippet description etc.

/**
 * Orders snippets by how much their symbols overlap the code around the caret.
 *
 * The token budget routinely truncates this list, so ordering decides which
 * context actually reaches the model. This used to be `shuffleArray`, which
 * made that a coin flip: the same cursor position could produce a good
 * completion or a bad one depending on which snippets happened to survive.
 *
 * Overlap is normalised by the square root of the snippet's symbol count.
 * Dividing by the raw count over-punishes a large, genuinely relevant file;
 * not normalising at all lets any big file win on volume. The square root is
 * the usual compromise (it is what TF-IDF length normalisation does).
 *
 * Sorting is stable, so equal scores keep their original source order --
 * root-path, then import definitions, then static context -- which is a
 * meaningful fallback rather than an arbitrary one.
 */
export const rankSnippetsByRelevance = <T extends AutocompleteSnippet>(
  snippets: T[],
  caretWindow: string,
): T[] => {
  if (snippets.length < 2) {
    return snippets;
  }

  const caretSymbols = getSymbolsForSnippet(caretWindow);
  if (caretSymbols.size === 0) {
    return snippets;
  }

  const scored = snippets.map((snippet, index) => {
    const symbols = getSymbolsForSnippet(snippet.content);
    let overlap = 0;
    for (const symbol of symbols) {
      if (caretSymbols.has(symbol)) {
        overlap++;
      }
    }
    return {
      snippet,
      index,
      score: symbols.size === 0 ? 0 : overlap / Math.sqrt(symbols.size),
    };
  });

  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ snippet }) => snippet);
};

function filterSnippetsAlreadyInCaretWindow(
  snippets: (AutocompleteCodeSnippet | AutocompleteStaticSnippet)[],
  caretWindow: string,
): (AutocompleteCodeSnippet | AutocompleteStaticSnippet)[] {
  return snippets.filter(
    (s) => s.content.trim() !== "" && !caretWindow.includes(s.content.trim()),
  );
}

/**
 * Orders already-selected snippets for maximum LLM prompt-cache (KV prefix
 * cache) reuse: most stable context first, most volatile context last.
 *
 * Selection still follows priority order (diagnostics, opened files, etc. get
 * their budget first), but emitting diagnostics or tab-MRU-ordered files at
 * line 1 invalidates the entire prefix cache on every transient syntax error
 * or tab switch.
 */
type SnippetBucketKey =
  | "diagnostics"
  | "clipboard"
  | "recentlyVisitedRanges"
  | "recentlyEditedRanges"
  | "recentlyOpenedFiles"
  | "base";

const EMISSION_TIER: Record<SnippetBucketKey, number> = {
  base: 0,
  recentlyOpenedFiles: 0,
  recentlyVisitedRanges: 0,
  recentlyEditedRanges: 1,
  clipboard: 1,
  diagnostics: 2,
};

function stableSnippetSortKey(snippet: AutocompleteSnippet): string {
  const fp =
    "filepath" in snippet && typeof snippet.filepath === "string"
      ? snippet.filepath
      : "";
  // Deterministic key that does not depend on tab MRU order or keystroke-by-
  // keystroke relevance score fluctuations.
  return `${snippet.type}\0${fp}\0${snippet.content.slice(0, 64)}`;
}

export function orderSnippetsForPromptCache(
  entries: Array<{ key: SnippetBucketKey; snippet: AutocompleteSnippet }>,
): AutocompleteSnippet[] {
  return entries
    .map((entry, index) => ({
      ...entry,
      index,
      tier: EMISSION_TIER[entry.key],
      sortKey: stableSnippetSortKey(entry.snippet),
    }))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        a.sortKey.localeCompare(b.sortKey) ||
        a.index - b.index,
    )
    .map((entry) => entry.snippet);
}

export const getSnippets = (
  helper: HelperVars,
  payload: SnippetPayload,
): AutocompleteSnippet[] => {
  // Every code bucket is stripped of anything already visible around the
  // cursor. Restricting this to `base` meant a range the user had just edited
  // in this file was sent as a snippet *and* sat a few lines later in the
  // prefix, paying twice for one piece of code -- and the copy in the snippet
  // is the older of the two.
  const withoutDuplicates = (snippets: AutocompleteCodeSnippet[]) =>
    filterSnippetsAlreadyInCaretWindow(
      snippets,
      helper.prunedCaretWindow,
    ) as AutocompleteCodeSnippet[];

  const snippets = {
    diagnostics: payload.diagnosticsSnippets,
    clipboard: payload.clipboardSnippets,
    recentlyVisitedRanges: withoutDuplicates(
      payload.recentlyVisitedRangesSnippets,
    ),
    recentlyEditedRanges: withoutDuplicates(
      payload.recentlyEditedRangeSnippets,
    ),
    recentlyOpenedFiles: withoutDuplicates(payload.recentlyOpenedFileSnippets),
    base: rankSnippetsByRelevance(
      filterSnippetsAlreadyInCaretWindow(
        [
          ...payload.rootPathSnippets,
          ...payload.importDefinitionSnippets,
          ...payload.staticSnippet,
        ],
        helper.prunedCaretWindow,
      ),
      helper.prunedCaretWindow,
    ),
  };

  // Define snippets with their priorities.
  //
  // Deliberately carries no `snippets` field: the loop below reads
  // `snippets[key]`, so a copy here was never read -- but it was still
  // evaluated, which meant the base bucket was filtered and ordered twice on
  // every keystroke.
  const snippetConfigs: {
    key: keyof typeof snippets;
    enabledOrPriority: boolean | number;
    defaultPriority: number;
  }[] = [
    {
      // An error beside the cursor is the most specific statement available
      // about what the user is trying to do, and it is a handful of tokens.
      key: "diagnostics",
      enabledOrPriority: helper.options.useDiagnostics,
      defaultPriority: 0,
    },
    {
      key: "clipboard",
      enabledOrPriority: helper.options.experimental_includeClipboard,
      defaultPriority: 1,
    },
    {
      key: "recentlyOpenedFiles",
      enabledOrPriority: helper.options.useRecentlyOpened,
      defaultPriority: 2,
    },
    {
      key: "recentlyVisitedRanges",
      enabledOrPriority:
        helper.options.experimental_includeRecentlyVisitedRanges,
      defaultPriority: 3,
      /* TODO: recentlyVisitedRanges also contain contents from other windows like terminal or output
      if they are visible. We should handle them separately so that we can control their priority
      and whether they should be included or not. */
    },
    {
      key: "recentlyEditedRanges",
      enabledOrPriority:
        helper.options.experimental_includeRecentlyEditedRanges,
      defaultPriority: 4,
    },

    {
      key: "base",
      enabledOrPriority: true,
      defaultPriority: 99, // make sure it's the last one to be processed, but still possible to override
    },
  ];

  // Create a readable order of enabled snippets
  const snippetOrder = snippetConfigs
    .filter(({ enabledOrPriority }) => enabledOrPriority)
    .map(({ key, enabledOrPriority, defaultPriority }) => ({
      key,
      priority:
        typeof enabledOrPriority === "number"
          ? enabledOrPriority
          : defaultPriority,
    }))
    .sort((a, b) => a.priority - b.priority);

  const finalSnippets: AutocompleteSnippet[] = [];
  const selectedEntries: Array<{
    key: SnippetBucketKey;
    snippet: AutocompleteSnippet;
  }> = [];
  let remainingTokenCount = getRemainingTokenCount(helper);

  // tracks already added filepaths for deduplication
  const addedFilepaths = new Set<string>();

  // Process snippets in priority order
  for (const { key } of snippetOrder) {
    // Special handling for recentlyOpenedFiles
    if (key === "recentlyOpenedFiles" && helper.options.useRecentlyOpened) {
      // Custom trimming
      const processedSnippets = formatOpenedFilesContext(
        // The deduplicated bucket, not the raw payload -- this branch used to
        // reach past the filtering above.
        snippets.recentlyOpenedFiles,
        remainingTokenCount,
        helper,
        finalSnippets,
        TOKEN_BUFFER,
      );

      // Add processed snippets to finalSnippets respecting token limits
      for (const snippet of processedSnippets) {
        if (!isValidSnippet(snippet)) continue;

        const snippetSize =
          countTokens(snippet.content, helper.modelName) + TOKEN_BUFFER;

        if (remainingTokenCount >= snippetSize) {
          finalSnippets.push(snippet);
          selectedEntries.push({ key, snippet });
          addedFilepaths.add(snippet.filepath);
          remainingTokenCount -= snippetSize;
        } else {
          continue; // Not enough tokens, try again with next snippet
        }
      }
    } else {
      // Normal processing for other snippet types
      const snippetsToProcess = snippets[key].filter(
        (snippet) =>
          snippet.type !== AutocompleteSnippetType.Code ||
          !addedFilepaths.has(snippet.filepath),
      );

      for (const snippet of snippetsToProcess) {
        if (!isValidSnippet(snippet)) continue;

        const snippetSize =
          countTokens(snippet.content, helper.modelName) + TOKEN_BUFFER;

        if (remainingTokenCount >= snippetSize) {
          finalSnippets.push(snippet);
          selectedEntries.push({ key, snippet });

          if ((snippet as AutocompleteCodeSnippet).filepath) {
            addedFilepaths.add((snippet as AutocompleteCodeSnippet).filepath);
          }

          remainingTokenCount -= snippetSize;
        } else {
          continue; // Not enough tokens, try again with next snippet
        }
      }
    }

    // If we're out of tokens, no need to process more snippet types
    if (remainingTokenCount <= 0) break;
  }

  return orderSnippetsForPromptCache(selectedEntries);
};
