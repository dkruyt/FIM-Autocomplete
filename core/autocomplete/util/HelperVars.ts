import { IDE, TabAutocompleteOptions } from "../..";
import {
  countTokens,
  pruneLinesFromBottom,
  pruneLinesFromTop,
} from "../../llm/countTokens";
import {
  AutocompleteLanguageInfo,
  languageForFilepath,
} from "../constants/AutocompleteLanguageInfo";
import { constructInitialPrefixSuffix } from "../templating/constructPrefixSuffix";

import { AstPath, getAst, getTreePathAtCursor } from "./ast";
import { AutocompleteInput } from "./types";

/**
 * A collection of variables that are often accessed throughout the autocomplete pipeline
 * It's noisy to re-calculate all the time or inject them into each function
 */
export class HelperVars {
  lang: AutocompleteLanguageInfo;
  treePath: AstPath | undefined;
  workspaceUris: string[] = [];

  private _fileContents: string | undefined;
  private _fileLines: string[] | undefined;
  private _fullPrefix: string | undefined;
  private _fullSuffix: string | undefined;
  private _prunedPrefix: string | undefined;
  private _prunedSuffix: string | undefined;

  private constructor(
    public readonly input: AutocompleteInput,
    public readonly options: TabAutocompleteOptions,
    public readonly modelName: string,
    private readonly ide: IDE,
  ) {
    this.lang = languageForFilepath(input.filepath);
  }

  private async init() {
    // Don't do anything if already initialized
    if (this._fileContents !== undefined) {
      return;
    }
    this.workspaceUris = await this.ide.getWorkspaceDirs();

    this._fileContents =
      this.input.manuallyPassFileContents ??
      (await this.ide.readFile(this.filepath));

    this._fileLines = this._fileContents.split("\n");

    // Construct full prefix/suffix (a few edge cases handled in here)
    const { prefix: fullPrefix, suffix: fullSuffix } =
      constructInitialPrefixSuffix(this.input, this._fileContents);
    this._fullPrefix = fullPrefix;
    this._fullSuffix = fullSuffix;

    const { prunedPrefix, prunedSuffix } = this.prunePrefixSuffix();
    this._prunedPrefix = prunedPrefix;
    this._prunedSuffix = prunedSuffix;

    try {
      const ast = await getAst(this.filepath, fullPrefix + fullSuffix);
      if (ast) {
        this.treePath = await getTreePathAtCursor(ast, fullPrefix.length);
      }
    } catch (e) {
      console.error("Failed to parse AST", e);
    }
  }

  static async create(
    input: AutocompleteInput,
    options: TabAutocompleteOptions,
    modelName: string,
    ide: IDE,
  ): Promise<HelperVars> {
    const instance = new HelperVars(input, options, modelName, ide);
    await instance.init();
    return instance;
  }

  prunePrefixSuffix() {
    // Construct basic prefix
    const maxPrefixTokens =
      this.options.maxPromptTokens * this.options.prefixPercentage;
    const rawPrunedPrefix = pruneLinesFromTop(
      this.fullPrefix,
      maxPrefixTokens,
      this.modelName,
    );
    const prunedPrefix = alignTopPrunedPrefix(this.fullPrefix, rawPrunedPrefix);

    // Construct suffix
    const maxSuffixTokens = Math.min(
      this.options.maxPromptTokens - countTokens(prunedPrefix, this.modelName),
      this.options.maxSuffixPercentage * this.options.maxPromptTokens,
    );
    const prunedSuffix = pruneLinesFromBottom(
      this.fullSuffix,
      maxSuffixTokens,
      this.modelName,
    );

    return {
      prunedPrefix,
      prunedSuffix,
    };
  }

  // Fast access
  get filepath() {
    return this.input.filepath;
  }
  get pos() {
    return this.input.pos;
  }

  get prunedCaretWindow() {
    return this.prunedPrefix + this.prunedSuffix;
  }

  // Getters for lazy access
  get fileContents(): string {
    if (this._fileContents === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fileContents",
      );
    }
    return this._fileContents;
  }

  get fileLines(): string[] {
    if (this._fileLines === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fileLines",
      );
    }
    return this._fileLines;
  }

  get fullPrefix(): string {
    if (this._fullPrefix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fullPrefix",
      );
    }
    return this._fullPrefix;
  }

  get fullSuffix(): string {
    if (this._fullSuffix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fullSuffix",
      );
    }
    return this._fullSuffix;
  }

  get prunedPrefix(): string {
    if (this._prunedPrefix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing prunedPrefix",
      );
    }
    return this._prunedPrefix;
  }

  get prunedSuffix(): string {
    if (this._prunedSuffix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing prunedSuffix",
      );
    }
    return this._prunedSuffix;
  }
}

const PREFIX_ANCHOR_BLOCK_LINES = 32;
const MIN_ANCHORED_PREFIX_LINES = 16;

/**
 * When `pruneLinesFromTop` drops leading lines from a large file, snap the
 * starting line forward to a `PREFIX_ANCHOR_BLOCK_LINES` boundary.
 *
 * Without this, typing one new line in a large file pushes one line off the top
 * of `prunedPrefix`, shifting line 1 on every newline and invalidating the
 * entire file-prefix KV cache. Snapping forward never exceeds `maxPrefixTokens`
 * and keeps the prefix start line pinned while editing within a block.
 */
export function alignTopPrunedPrefix(
  fullPrefix: string,
  prunedPrefix: string,
  blockLines = PREFIX_ANCHOR_BLOCK_LINES,
): string {
  if (prunedPrefix === fullPrefix || blockLines <= 1) {
    return prunedPrefix;
  }
  const fullLines = fullPrefix.split("\n");
  const prunedLines = prunedPrefix.split("\n");
  const startLine = fullLines.length - prunedLines.length;
  if (startLine <= 0) {
    return prunedPrefix;
  }
  const alignedStart = Math.ceil(startLine / blockLines) * blockLines;
  const remaining = fullLines.length - alignedStart;
  if (alignedStart <= startLine || remaining < MIN_ANCHORED_PREFIX_LINES) {
    return prunedPrefix;
  }
  return fullLines.slice(alignedStart).join("\n");
}
