'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../site/networker-core.js');

test('v4 RGB and historical BrickColor observations keep exact preset matches independent', () => {
  const common = {status: 'ok', assets: [{id: '617605556', type_id: 8, type_name: 'Hat'}],
    scales: {height: 1}, rig_type: 'R15'};
  const old = {...common, body_colors: {headColorId: 1}};
  const current = {...common, configuration_format: 'rgb_v4', body_colors: {headColor: 'f8f8f8'}};
  const comparison = core.compareAvatars(old, current);
  assert.equal(comparison.exactAssetSet, true);
  assert.equal(comparison.configurationMatch, null);
  assert.equal(core.reviewAvatar(current).fullMatches[0].id, 'greenbean');
  assert.equal(core.compareAvatars(current, {...current}).configurationMatch, true);
  assert.equal(core.compareAvatars(current, {...current, body_colors: {headColor: '000000'}}).configurationMatch, false);
});
