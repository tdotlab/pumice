import test from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_ASSET_SCHEME, resolveNoteRelativePath, vaultImageSrc } from '../src/asset-url.ts';

test('builds the local image URL for a plain vault-relative path', () => {
  assert.equal(IMAGE_ASSET_SCHEME, 'pumice-image');
  assert.equal(
    vaultImageSrc('images/diagram.png'),
    'pumice-image://localhost/images/diagram.png',
  );
  assert.equal(
    vaultImageSrc('notes/2026/diagram.webp'),
    'pumice-image://localhost/notes/2026/diagram.webp',
  );
});

test('decodes marked-encoded spaces and Unicode once before re-encoding', () => {
  // marked produces percent-encoded src attributes for these two forms.
  assert.equal(
    vaultImageSrc('images/pic%20one.png'),
    'pumice-image://localhost/images/pic%20one.png',
  );
  assert.equal(
    vaultImageSrc('images/%E6%97%A5%E6%9C%AC.png'),
    'pumice-image://localhost/images/%E6%97%A5%E6%9C%AC.png',
  );
});

test('keeps a literal percent sign intact', () => {
  assert.equal(
    vaultImageSrc('images/100%.png'),
    'pumice-image://localhost/images/100%25.png',
  );
});

test('preserves dot segments for the shell to validate', () => {
  assert.equal(
    vaultImageSrc('notes/../images/pic.png'),
    'pumice-image://localhost/notes/../images/pic.png',
  );
});

test('refuses absolute, backslash, drive-relative, protocol-relative and scheme-carrying references', () => {
  for (const reference of [
    '',
    '   ',
    '/etc/passwd.png',
    '//example.com/x.png',
    '\\foo.png',
    '\\\\server\\share\\x.png',
    '%5Cfoo.png',
    'C:foo.png',
    'C:\\images\\pic.png',
    'https://example.com/x.png',
    'file:///etc/passwd.png',
    'data:image/png;base64,AAAA',
    'https%3A%2F%2Fexample.com%2Fx.png',
    null,
    undefined,
    42,
  ]) {
    assert.equal(vaultImageSrc(reference), '', String(reference));
  }
});

test('uses the runtime convertFileSrc hook when Tauri provides one', () => {
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc(path, scheme) {
        calls.push([path, scheme]);
        return `mock://${scheme}/${encodeURIComponent(path)}`;
      },
    },
  };
  try {
    assert.equal(
      vaultImageSrc('images/%E6%97%A5%E6%9C%AC.png'),
      `mock://pumice-image/${encodeURIComponent('images/日本.png')}`,
    );
    assert.deepEqual(calls, [['images/日本.png', 'pumice-image']]);
  } finally {
    delete globalThis.window;
  }
});

test('resolves note-relative ./ and ../ image paths against notePath', () => {
  assert.equal(resolveNoteRelativePath('./pic.png', 'Field Notes/bed.md'), 'Field Notes/pic.png');
  assert.equal(
    resolveNoteRelativePath('../attachments/a.png', 'Field Notes/bed.md'),
    'attachments/a.png',
  );
  assert.equal(
    vaultImageSrc('./my%20pic.png', 'notes/sub/daily.md'),
    'pumice-image://localhost/notes/sub/my%20pic.png',
  );
  assert.equal(
    vaultImageSrc('../attachments/map.png', 'Field Notes/bed.md'),
    'pumice-image://localhost/attachments/map.png',
  );
  // Vault-root-relative paths stay vault-root-relative when notePath is given.
  assert.equal(
    vaultImageSrc('images/pic.png', 'notes/daily.md'),
    'pumice-image://localhost/images/pic.png',
  );
});

test('rejects note-relative paths that escape above vault root or carry backslashes/schemes', () => {
  assert.equal(vaultImageSrc('../../escape.png', 'notes/daily.md'), '');
  assert.equal(vaultImageSrc('../escape.png', 'root.md'), '');
  assert.equal(vaultImageSrc('./sub\\pic.png', 'notes/daily.md'), '');
  assert.equal(vaultImageSrc('./pic.png', 'C:\\vault\\daily.md'), '');
  assert.equal(vaultImageSrc('./pic.png', '/abs/daily.md'), '');
  assert.equal(vaultImageSrc('C:pic.png', 'notes/daily.md'), '');
});
