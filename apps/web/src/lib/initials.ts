/** The first letter of a word, a whole code point, in capitals. */
const letter = (word: string): string => Array.from(word)[0]?.toUpperCase() ?? "";

/**
 * The mark on a person's avatar: the first letter of the first word of the name and of the last one, in capitals ("Maria
 * Rossi" is "MR"), or the one letter of a single word. A letter is a whole code point, so an accented capital or an emoji
 * is not cut in half. A name with nothing in it is "?".
 */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  const last = words[words.length - 1];
  if (!first || !last) return "?";
  return words.length === 1 ? letter(first) : letter(first) + letter(last);
}

/**
 * The panel's mark, drawn from its name: the first letter of each of the first two words ("Hosting Panel" is "HP", "Rossi"
 * is "R", "Studio Rossi Web" is "SR"). A name with nothing in it is "?". The mark is never stored: it follows the name.
 */
export function brandMark(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  return words.length === 0 ? "?" : words.map(letter).join("");
}
