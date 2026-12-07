'use strict';
// Compatibility shim — this file used to export a second, competing
// `getpp` command, so which implementation answered `.getpp` depended on
// filesystem load order (and `.pp` always ran the other copy). The single
// canonical implementation now lives in ./getpp.js; this file re-exports
// it so every name and alias points at the same code. The file can be
// deleted outright; it is kept only so a patch deploy that cannot delete
// files stays consistent.
module.exports = require('./getpp');
