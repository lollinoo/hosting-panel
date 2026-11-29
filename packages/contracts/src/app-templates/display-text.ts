/**
 * What a person may be shown of text an application printed (a log line, a line of a task's output): no control
 * character but the tab, none of the characters that set the direction of text and could make a line read as something
 * else (the embeddings and overrides U+202A-U+202E, the isolates U+2066-U+2069, the marks U+200E, U+200F and U+061C),
 * and no unpaired surrogate. The joiners U+200C and U+200D stay: emoji and several scripts need them. A line break is
 * a control character, so a text of several lines is cleaned one line at a time.
 *
 * The order with the masking of secret values matters: a character taken out of the middle of a value that the mask
 * did not match would join the value back. Where the text is masked by code that runs after this one, clean first, and
 * mask a value that holds such a character in its cleaned form too.
 */
const NOT_SHOWN = /[^\P{Cc}\t]|[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]|\p{Cs}/gu;

export function appStackDisplayText(text: string): string {
  return text.replace(NOT_SHOWN, "");
}

/**
 * A private value as a cleaned log line shows it: each of its lines cleaned, its line breaks as they were. The log
 * reader masks this form too, and refuses a read when it is shorter than the minimum of a private value, so a new
 * value is measured by it.
 */
export function appStackDisplayValue(value: string): string {
  return value
    .split(/(\r?\n)/)
    .map((part, index) => (index % 2 === 0 ? appStackDisplayText(part) : part))
    .join("");
}
