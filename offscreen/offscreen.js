/**
 * offscreen.js — ZIP generation via JSZip
 *
 * This document exists purely to provide access to URL.createObjectURL(),
 * which is unavailable in MV3 service workers.
 *
 * Receives: { type: 'GENERATE_ZIP', files: { [path]: string } }
 * Sends:    { type: 'ZIP_READY', blobUrl: string }
 *        or { type: 'ZIP_ERROR', error: string }
 */

(function () {
  'use strict';

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type !== 'GENERATE_ZIP') return;

    const { files } = message;

    generateZip(files)
      .then((blobUrl) => {
        chrome.runtime.sendMessage({ type: 'ZIP_READY', blobUrl });
      })
      .catch((err) => {
        chrome.runtime.sendMessage({ type: 'ZIP_ERROR', error: err.message || String(err) });
      });

    // Return true to indicate async response (not strictly needed here since we
    // use sendMessage instead of sendResponse, but good practice)
    return false;
  });

  async function generateZip(files) {
    if (typeof JSZip === 'undefined') {
      throw new Error('JSZip library not loaded. Check that lib/jszip.min.js is present.');
    }

    const zip = new JSZip();

    for (const [path, content] of Object.entries(files)) {
      zip.file(path, content);
    }

    const blob = await zip.generateAsync({
      type: 'blob',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    return URL.createObjectURL(blob);
  }
})();
