// Count Unicode code points without allocating an array for the entire input.
export function codePointLength(text) {
  if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
  let count = 0;
  for (let i = 0; i < text.length; count++) i += text.codePointAt(i) > 0xffff ? 2 : 1;
  return count;
}

// Copy only the bounded prefix so a retained event cannot pin a large source string.
export function codePointPrefix(text, limit) {
  return text[Symbol.iterator]().take(limit).toArray().join('');
}
