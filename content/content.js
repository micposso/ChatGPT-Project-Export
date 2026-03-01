/**
 * content.js — ChatGPT Project ID Detection
 *
 * Three-layer detection attempted in order:
 *   1. URL pattern matching
 *   2. DOM inspection (nav links)
 *   3. Network sniffer (fetch monkey-patch via injected page-world script)
 */

(function () {
  'use strict';

  let lastDetectedProjectId = null;
  let lastDetectedTitle = null;

  // ─── Layer 1: URL-based detection ────────────────────────────────────────────

  function detectFromUrl(url) {
    try {
      const parsed = new URL(url);

      // /g/PROJECTID or /g/PROJECTID/... style paths
      const gPathMatch = parsed.pathname.match(/^\/g\/([a-zA-Z0-9_-]{10,})/);
      if (gPathMatch) return gPathMatch[1];

      // /project/UUID style paths
      const projectPathMatch = parsed.pathname.match(
        /\/project\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
      );
      if (projectPathMatch) return projectPathMatch[1];

      // ?project=UUID query param
      const projectParam = parsed.searchParams.get('project');
      if (projectParam) return projectParam;

    } catch (_) { /* ignore */ }
    return null;
  }

  // ─── Layer 2: DOM inspection ──────────────────────────────────────────────────

  function detectFromDom() {
    // Look for active/selected nav item with a project-like href or data-id
    const uuidPattern = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
    const shortIdPattern = /\/g\/([a-zA-Z0-9_-]{10,})/;

    // Check aria-current links (active nav items)
    const activeLinks = document.querySelectorAll('a[aria-current], a[aria-selected="true"]');
    for (const link of activeLinks) {
      const href = link.getAttribute('href') || '';
      const uuidMatch = href.match(uuidPattern);
      if (uuidMatch) return uuidMatch[1];
      const shortMatch = href.match(shortIdPattern);
      if (shortMatch) return shortMatch[1];
    }

    // Check links with data-id attributes that contain project IDs
    const dataIdLinks = document.querySelectorAll('[data-project-id], [data-id]');
    for (const el of dataIdLinks) {
      const id = el.getAttribute('data-project-id') || el.getAttribute('data-id');
      if (id && uuidPattern.test(id)) return id.match(uuidPattern)[1];
    }

    // Scan all nav links for project-like patterns
    const navLinks = document.querySelectorAll('nav a, aside a');
    for (const link of navLinks) {
      const href = link.getAttribute('href') || '';
      const uuidMatch = href.match(uuidPattern);
      if (uuidMatch) {
        // Verify this is an active/selected item by checking parent or class
        const isActive =
          link.classList.contains('active') ||
          link.closest('[aria-current]') ||
          link.closest('.active') ||
          window.location.pathname.includes(href);
        if (isActive) return uuidMatch[1];
      }
    }

    return null;
  }

  // ─── Layer 3: Network sniffer ─────────────────────────────────────────────────

  function injectNetworkSniffer() {
    // Only inject once
    if (document.getElementById('__chatgpt_exporter_sniffer')) return;

    const script = document.createElement('script');
    script.id = '__chatgpt_exporter_sniffer';
    script.textContent = `
(function () {
  const _origFetch = window.fetch;
  const uuidPattern = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const projectPattern = /\\/projects\\/([a-zA-Z0-9_-]+)/;

  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';

    // Match /backend-api/projects/{id} or similar
    const projMatch = url.match(projectPattern);
    if (projMatch) {
      window.dispatchEvent(new CustomEvent('__chatgpt_project_detected', {
        detail: { projectId: projMatch[1] }
      }));
    }

    // Also check for UUID in any backend-api call
    const uuidMatch = url.match(uuidPattern);
    if (uuidMatch && url.includes('backend-api')) {
      window.dispatchEvent(new CustomEvent('__chatgpt_project_detected', {
        detail: { projectId: uuidMatch[1] }
      }));
    }

    return _origFetch.apply(this, arguments);
  };
})();
`;
    (document.head || document.documentElement).appendChild(script);
    script.remove(); // Remove DOM node after execution (script already ran)

    // Listen for events from the injected page-world script
    window.addEventListener('__chatgpt_project_detected', (e) => {
      const { projectId } = e.detail || {};
      if (projectId) notifyBackground(projectId, detectTitleFromDom());
    });
  }

  // ─── Title detection ──────────────────────────────────────────────────────────

  function detectTitleFromDom() {
    // Try common selectors for the project title
    const selectors = [
      'h1',
      '[data-testid="project-title"]',
      '.project-title',
      'title',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.trim()) {
        const text = el.textContent.trim();
        // Filter out generic page titles
        if (!text.toLowerCase().includes('chatgpt') || text.length > 10) {
          return text.replace(' - ChatGPT', '').trim();
        }
      }
    }
    return document.title.replace(' - ChatGPT', '').trim() || 'ChatGPT Project';
  }

  // ─── Notify background ────────────────────────────────────────────────────────

  function notifyBackground(projectId, projectTitle) {
    if (projectId === lastDetectedProjectId && projectTitle === lastDetectedTitle) return;

    lastDetectedProjectId = projectId;
    lastDetectedTitle = projectTitle;

    chrome.runtime.sendMessage({
      type: 'PROJECT_ID_DETECTED',
      projectId,
      projectTitle: projectTitle || 'ChatGPT Project',
    }).catch(() => { /* popup not open, ignore */ });
  }

  // ─── Main detection runner ────────────────────────────────────────────────────

  function runDetection() {
    const url = window.location.href;
    let projectId = null;

    // Layer 1: URL
    projectId = detectFromUrl(url);

    // Layer 2: DOM (if URL didn't work)
    if (!projectId) {
      projectId = detectFromDom();
    }

    // Layer 3: inject sniffer (always inject so it catches future requests)
    injectNetworkSniffer();

    if (projectId) {
      notifyBackground(projectId, detectTitleFromDom());
    } else {
      // Notify background that no project is detected (clear state)
      if (lastDetectedProjectId !== null) {
        lastDetectedProjectId = null;
        lastDetectedTitle = null;
        chrome.runtime.sendMessage({ type: 'PROJECT_ID_CLEARED' }).catch(() => {});
      }
    }
  }

  // ─── SPA navigation observers ─────────────────────────────────────────────────

  // Re-run on popstate (back/forward navigation)
  window.addEventListener('popstate', () => {
    lastDetectedProjectId = null; // force re-notify
    setTimeout(runDetection, 200);
  });

  // MutationObserver for React/SPA nav changes
  const observer = new MutationObserver(() => {
    const currentUrl = window.location.href;
    if (currentUrl !== observer._lastUrl) {
      observer._lastUrl = currentUrl;
      lastDetectedProjectId = null; // force re-notify
      setTimeout(runDetection, 300);
    }
  });
  observer._lastUrl = window.location.href;
  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
  });

  // Initial detection
  runDetection();

  // Also run after a short delay (page may still be loading)
  setTimeout(runDetection, 1500);
  setTimeout(runDetection, 4000);
})();
