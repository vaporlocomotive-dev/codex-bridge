import { createHash } from 'node:crypto';

export interface Placeholder {
  marker: string;
  value: string;
}

export interface ProtectedText {
  text: string;
  placeholders: Placeholder[];
}

const PLACEHOLDER_PATTERN =
  /<\/?[A-Za-z][^<>\r\n]*>|%(?:%|(?:\d{1,6}\$)?[-+#0']*(?:[1-9]\d*)?(?:\.\d+)?(?:(?:hh|ll|[hljztL])[diuoxXfFeEgGaAcspn]|[A-Za-z]))|\{[\dA-Za-z_][^{}\r\n]*\}|\\(?:[nrt]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})|\[\/?[A-Za-z][^\[\]\r\n]*\]|__CXPH_[A-F0-9]{10}X*_\d+__/g;

export function protectPlaceholders(input: string, namespace = ''): ProtectedText {
  let salt = createHash('sha256')
    .update(namespace + '\0' + input)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  while (input.includes('__CXPH_' + salt + '_')) {
    salt += 'X';
  }
  const placeholders: Placeholder[] = [];
  const text = input.replace(PLACEHOLDER_PATTERN, (value) => {
    const marker = '__CXPH_' + salt + '_' + placeholders.length + '__';
    placeholders.push({ marker, value });
    return marker;
  });
  return { text, placeholders };
}

export function restorePlaceholders(output: string, placeholders: Placeholder[]): string {
  const values = new Map(placeholders.map((placeholder) => [placeholder.marker, placeholder.value]));
  const counts = new Map<string, number>();
  let hasUnknownMarker = false;
  const scanPattern = /__CXPH_[A-F0-9]{10}X*_\d+__/g;
  for (const match of output.matchAll(scanPattern)) {
    const marker = match[0];
    if (!values.has(marker)) {
      hasUnknownMarker = true;
      continue;
    }
    counts.set(marker, (counts.get(marker) ?? 0) + 1);
  }
  for (const placeholder of placeholders) {
    if ((counts.get(placeholder.marker) ?? 0) !== 1) {
      throw new Error('Codex changed or removed a protected placeholder');
    }
  }
  if (hasUnknownMarker) {
    throw new Error('Codex returned an unknown protected placeholder');
  }
  return output.replace(/__CXPH_[A-F0-9]{10}X*_\d+__/g, (marker) => values.get(marker) ?? marker);
}
