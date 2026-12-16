import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../GlobalChatOverlay.tsx'), 'utf8');

test('global chat renders assistant markdown instead of exposing syntax', () => {
    assert.match(source, /import ReactMarkdown from ['"]react-markdown['"]/);
    assert.match(
        source,
        /<ReactMarkdown[\s\S]*?>\s*\{content\}\s*<\/ReactMarkdown>/,
        'assistant messages must render markdown so emphasis and code are readable',
    );
});

test('global chat markdown keeps streamed long tokens inside the panel', () => {
    assert.match(source, /max-w-\[85%\][^"\n]*break-words/);
});
