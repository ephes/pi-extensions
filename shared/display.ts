import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";

/**
 * Project untrusted terminal text before styling; preserve visible Unicode, tabs and line breaks.
 * Drops the half of an emoji that a shortened preview can end with (/u matches only unpaired surrogates).
 */
export function displayText(text: string): string {
  return stripTerminalSequences(text.replace(/[\uD800-\uDFFF]/gu, ""))
    .split("\n")
    .map((line) => line.split("\t").map(replaceControlCharacters).join("\t"))
    .join("\n");
}
