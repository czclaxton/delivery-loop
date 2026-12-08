'use strict';

function formatDisplayName(name) {
  return name;
}

function formatAuditName(name) {
  return `[${formatDisplayName(name)}]`;
}

module.exports = { formatDisplayName, formatAuditName };
