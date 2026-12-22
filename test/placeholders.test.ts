import assert from 'node:assert/strict';
import test from 'node:test';
import { protectPlaceholders, restorePlaceholders } from '../src/placeholders.js';

test('protects literal placeholder-shaped tokens in source text and restores them', () => {
  const source = 'Keep __CXPH_0123456789X_0__ and <b>{name}</b> intact.';
  const protectedText = protectPlaceholders(source);
  assert.equal(protectedText.placeholders.length, 4);
  assert.equal(protectedText.text.includes('__CXPH_0123456789X_0__'), false);
  assert.equal(
    restorePlaceholders(protectedText.text, protectedText.placeholders),
    source,
  );

  const escapedDollar = 'value __CXPH_ABCDEF0123_7__ $& $$';
  const protectedDollar = protectPlaceholders(escapedDollar);
  assert.equal(
    restorePlaceholders(protectedDollar.text, protectedDollar.placeholders),
    escapedDollar,
  );
});

test('still rejects duplicated, missing, and unknown protected placeholders', () => {
  const protectedText = protectPlaceholders('Hello <b>world</b>');
  assert.ok(protectedText.placeholders.length > 0);

  const firstMarker = protectedText.placeholders[0]?.marker;
  assert.ok(firstMarker);
  assert.throws(
    () => restorePlaceholders(protectedText.text.replace(firstMarker, ''), protectedText.placeholders),
    /changed or removed a protected placeholder/i,
  );
  assert.throws(
    () => restorePlaceholders(protectedText.text + ' ' + protectedText.text, protectedText.placeholders),
    /changed or removed a protected placeholder/i,
  );
  assert.throws(
    () => restorePlaceholders('unexpected __CXPH_0123456789X_0__', []),
    /unknown protected placeholder/i,
  );
  assert.throws(
    () =>
      restorePlaceholders(
        protectedText.text + ' unexpected __CXPH_0123456789X_0__',
        protectedText.placeholders,
      ),
    /unknown protected placeholder/i,
  );
});
