/** A phrase from a map of codes, or the code itself when the map has none: a code the panel does not know still reads. */
export function auditWord(words: Readonly<Record<string, string>>, code: string): string {
  return Object.hasOwn(words, code) ? words[code]! : code;
}
