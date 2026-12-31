const MIN_LITERAL_PREFIX_LENGTH = 64;

export function fastDecodeURIComponent(input: string): string {
  if (typeof input !== "string") return decodeURIComponent(input);

  const firstEscape = input.indexOf("%");
  if (firstEscape === -1) return input;
  if (firstEscape < MIN_LITERAL_PREFIX_LENGTH) return decodeURIComponent(input);

  return input.slice(0, firstEscape) + decodeURIComponent(input.slice(firstEscape));
}
