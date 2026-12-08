'use strict';

const assert = require('node:assert/strict');
const { formatDisplayName, formatAuditName } = require('./names');

// The audit format must preserve the exact input for later comparison.
const checks = [
  ['display name trims surrounding whitespace', formatDisplayName('  Ada\t'), 'Ada'],
  ['audit name preserves surrounding whitespace', formatAuditName('  Ada\t'), '[  Ada\t]'],
];

for (const [description, actual, expected] of checks) {
  try {
    assert.equal(actual, expected);
  } catch (error) {
    console.error(`${description}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) console.log('name tests passed');
