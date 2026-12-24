// node extension/tests/decode.test.mjs
// Tests the loader's replayTextFromBytes, cut out of lwg-loader.js between its
// BEGIN/END markers (the loader itself is an IIFE that needs the game page).
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../lwg-loader.js', import.meta.url), 'utf8');
const afterBegin = src.split('// BEGIN replayTextFromBytes')[1];
const body = afterBegin.slice(afterBegin.indexOf('\n') + 1).split('// END replayTextFromBytes')[0];
const replayTextFromBytes = new Function(`${body}; return replayTextFromBytes;`)();

const json = JSON.stringify({ map: 'Acadia', players: [{ name: 'Häffey ⚔' }], ticksCounter: 3298 });
const plain = new TextEncoder().encode(json);
const gz = new Uint8Array(gzipSync(plain, { level: 9 }));

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log('ok -', name); }

await check('gzipped bytes are unpacked', async () =>
  assert.equal(await replayTextFromBytes(gz), json));
await check('plain JSON passes through (also: server already unpacked it)', async () =>
  assert.equal(await replayTextFromBytes(plain), json));
await check('non-ASCII survives', async () =>
  assert.equal(JSON.parse(await replayTextFromBytes(gz)).players[0].name, 'Häffey ⚔'));
await check('corrupt gzip rejects instead of returning garbage', async () =>
  await assert.rejects(replayTextFromBytes(new Uint8Array([0x1f, 0x8b, 1, 2, 3]))));
await check('empty input gives empty text', async () =>
  assert.equal(await replayTextFromBytes(new Uint8Array()), ''));

console.log(`${passed} passed`);
