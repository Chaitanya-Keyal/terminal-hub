// Indic scripts (Devanagari, Bengali, Tamil…) shaped as words. xterm.js draws one cell at a time,
// which breaks them: vowel signs stand apart (पत ा), conjuncts come undone. tmux and the programs
// in it give a vowel sign a cell of its own, so the cells stay as they are, but each run of these
// letters is drawn over its cells as one piece of text, which the browser shapes. The WebGL
// renderer (the page's default) does this for "joined" cells, as it does for ligatures; the DOM
// renderer, the fallback, ignores joiners and draws them as before.
/** @typedef {import('@xterm/xterm').Terminal} Terminal */

// Two characters or more: one alone has nothing to join, and xterm.js's WebGL renderer can't take it
// (once it's drawn, every cell after it, down to the last row, comes out as an unknown character).
const RUN = /[ऀ-෿‌‍]{2,}/g;  // Devanagari to Sinhala, and the joiners between letters

/** @param {Terminal} term */
export function shapeIndic(term) {
  term.registerCharacterJoiner(text => {
    /** @type {[number, number][]} */ const runs = [];
    for (const m of text.matchAll(RUN)) runs.push([m.index, m.index + m[0].length]);
    return runs;
  });
}
