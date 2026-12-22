'use strict';

/* global window, document */

/*
 * Script of the diagram frame (diagram-frame.html). A classic script, served
 * as it is: the page has an opaque origin, where a module could not be loaded.
 *
 * It takes one kind of message from the application, the text of a diagram,
 * and gives one of two answers: the size of what it drew, or an error. It can
 * do nothing else: the page's policy leaves it no network, and its origin no
 * cookie, storage or access to the application's page.
 */
(() => {
  // The application's origin: this page's address. (Its own origin is opaque.)
  const APPLICATION = new URL(window.location.href).origin;
  /** Longest diagram drawn, in characters; the application checks it too. */
  const MAX_TEXT = 20000;
  /** Most links between nodes of one diagram. */
  const MAX_EDGES = 400;
  const root = document.getElementById('diagram');
  let library = null;

  /**
   * Loads the diagram library, once, from a file of the application.
   *
   * @param {string} address - Address of the script.
   * @returns {Promise<object>} The library.
   */
  function load(address) {
    return new Promise((resolve, reject) => {
      const url = new URL(address, window.location.href);
      if (url.origin !== APPLICATION) {
        reject(new Error('not a script of the application'));
        return;
      }
      const script = document.createElement('script');
      script.src = url.href;
      script.onload = () => {
        if (typeof window.mermaid === 'object' && window.mermaid !== null) resolve(window.mermaid);
        else reject(new Error('the library did not load'));
      };
      script.onerror = () => {
        reject(new Error('the library did not load'));
      };
      document.head.append(script);
    });
  }

  /**
   * Answers the application, and nobody else.
   *
   * @param {{type: 'size', id: number, width: number, height: number} | {type: 'error', id: number}} message - The answer.
   */
  function answer(message) {
    window.parent.postMessage(message, APPLICATION);
  }

  /**
   * Draws a diagram and answers with its size.
   *
   * @param {{id: number, text: string, script: string, dark: boolean}} request - What the application asked.
   */
  async function draw(request) {
    try {
      library ??= load(request.script);
      const mermaid = await library;
      mermaid.initialize({
        startOnLoad: false,
        // No HTML of the diagram's in labels, no click handler.
        securityLevel: 'strict',
        theme: request.dark ? 'dark' : 'default',
        maxTextSize: MAX_TEXT,
        maxEdges: MAX_EDGES,
        suppressErrorRendering: true,
        fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
      });
      document.documentElement.style.colorScheme = request.dark ? 'dark' : 'light';
      const { svg } = await mermaid.render(`diagram-${String(request.id)}`, request.text);
      root.innerHTML = svg;
      // A link in a diagram would navigate this frame: none is left.
      for (const link of root.querySelectorAll('a')) {
        link.removeAttribute('href');
        link.removeAttribute('xlink:href');
      }
      const drawn = root.querySelector('svg');
      const box = drawn === null ? null : drawn.viewBox.baseVal;
      if (box === null || !(box.width > 0) || !(box.height > 0)) throw new Error('nothing drawn');
      answer({ type: 'size', id: request.id, width: box.width, height: box.height });
    } catch {
      root.textContent = '';
      answer({ type: 'error', id: request.id });
    }
  }

  window.addEventListener('message', (event) => {
    // From the application's page that frames this one, and from nothing else.
    if (event.source !== window.parent || event.origin !== APPLICATION) return;
    const data = event.data;
    if (
      typeof data !== 'object' ||
      data === null ||
      data.type !== 'render' ||
      !Number.isSafeInteger(data.id) ||
      typeof data.text !== 'string' ||
      data.text.length > MAX_TEXT ||
      typeof data.script !== 'string' ||
      data.script.length > 2048 ||
      typeof data.dark !== 'boolean'
    )
      return;
    void draw({ id: data.id, text: data.text, script: data.script, dark: data.dark });
  });

  // Nothing in a diagram is followed.
  document.addEventListener(
    'click',
    (event) => {
      event.preventDefault();
    },
    true,
  );
})();
