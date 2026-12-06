// node tools/aosp/prebuilt-steps.test.mjs
import assert from 'node:assert/strict';
import { verifyAppCommand } from './prebuilt-steps.mjs';

assert.equal(verifyAppCommand('com.example.minesweeper'), 'cmd package compile -m verify -f com.example.minesweeper');
assert.throws(() => verifyAppCommand('x; reboot'));
assert.throws(() => verifyAppCommand('nodots'));
console.log('prebuilt-steps: ok');
