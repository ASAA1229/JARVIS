/*
 * JARVIS browser extension: edition constant (E3:D4.21). build.mjs overwrites this file in every build
 * with the edition being built (learn or assist). The unbuilt source defaults to the read-only assist
 * edition, so a tree that was never built can never record traces.
 */
(function (root) {
  'use strict';
  root.JarvisEdition = Object.freeze({ id: 'assist', name: 'JARVIS (Browser)', recordsTraces: false });
})(typeof self !== 'undefined' ? self : globalThis);
