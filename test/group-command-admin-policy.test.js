'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.__CORE__ = require('node:path').resolve(__dirname, '../talkless');

const protectedCommands = [
  ['add', require('../talkless/commands/admin/add')],
  ['kick', require('../talkless/commands/admin/kick')],
  ['kickall', require('../talkless/commands/admin/kickall')],
  ['promote', require('../talkless/commands/admin/promote')],
  ['demote', require('../talkless/commands/admin/demote')],
  ['demoteall', require('../talkless/commands/admin/demoteall')],
  ['mute', require('../talkless/commands/admin/mute')],
  ['unmute', require('../talkless/commands/admin/unmute')],
  ['approve', require('../talkless/commands/admin/approve')],
  ['reject', require('../talkless/commands/admin/reject')],
  ['grouplink', require('../talkless/commands/admin/grouplink')],
  ['invite', require('../talkless/commands/owner/invite')],
];

test('mutating group commands and invite-link actions require group and bot admin checks', () => {
  for (const [name, command] of protectedCommands) {
    assert.equal(command.groupOnly, true, `${name} must only run in groups`);
    assert.equal(command.botAdminNeeded, true, `${name} must verify the paired bot is a group admin`);
  }
});
