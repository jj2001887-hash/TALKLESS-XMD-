'use strict';
// Default pool for auto-like status reactions. One entry per emoji; the heart keeps its
// \uFE0F variation selector so WhatsApp renders it as the red emoji, not a text glyph.
const DEFAULT_STATUS_EMOJIS = [
  '\u2705', '\u23F3', '\u{1F979}', '\u{1F972}', '\u{1F97A}', '\u{1F496}', '\u{1F62D}',
  '\u{1F64C}', '\u{1FA84}', '\u{1FAE0}', '\u{1F629}', '\u{1F617}', '\u{1F643}', '\u{1F499}',
  '\u{1FA75}', '\u{1F389}', '\u2665\uFE0F',
  // more variety so consecutive statuses rarely look alike
  '\u{1F525}', '\u{1F60D}', '\u{1F4AF}', '\u2728', '\u{1F60E}', '\u{1F970}', '\u{1F44F}', '\u{1F4AB}',
  '\u{1F929}', '\u{1F64F}', '\u{1FAF6}', '\u{1F973}', '\u{1F602}', '\u{1F49C}', '\u{1F49A}', '\u{1F91D}',
  '\u{1F62E}', '\u{1F31F}', '\u2764\uFE0F', '\u{1F60A}',
];

// Pools earlier versions saved to disk as the default. A stored pool equal to one of
// these was never customised by the owner, so it is replaced by the current default.
const OLD_DEFAULT_POOLS = [
  ['\u2705', '\u23F3', '\u{1F979}', '\u{1F972}', '\u{1F97A}', '\u{1F496}', '\u{1F62D}', '\u{1F64C}', '\u{1FA84}', '\u{1FAE0}', '\u{1F629}', '\u{1F617}', '\u{1F643}', '\u{1F499}', '\u{1FA75}', '\u{1F389}', '\u2665\uFE0F'],
  ['\u{1F979}', '\u{1F92D}', '\u{1F970}', '\u{1F496}', '\u{1F304}', '\u2705', '\u261D\uFE0F', '\u263A\uFE0F', '\u{1F62D}', '\u{1F972}', '\u{1F614}', '\u{1F629}', '\u{1FAE0}', '\u{1F97A}'],
];

module.exports = { DEFAULT_STATUS_EMOJIS, OLD_DEFAULT_POOLS };
