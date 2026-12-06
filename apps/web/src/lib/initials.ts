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
  const letter = (word: string) => Array.from(word)[0]?.toLocaleUpperCase() ?? "";
  return words.length === 1 ? letter(first) : letter(first) + letter(last);
}
