'use strict';

const assert = require('node:assert/strict');
const { countWords } = require('./tally');

assert.equal(countWords('one'), 1);
assert.equal(countWords('one two three'), 3);
console.log('tally tests passed');
