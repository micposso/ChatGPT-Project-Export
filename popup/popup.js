/**
 * popup.js — ChatGPT Project Exporter Popup UI
 *
 * Manages five UI states: idle | ready | loading | error | success
 */

(function () {
  'use strict';

  // ─── DOM references ─────────────────────────────────────────────────────────

  const states = {
    idle: document.getElementById('state-idle'),
    ready: document.getElementById('state-ready'),
    loading: document.getElementById('state-loading'),
    error: document.getElementById('state-error'),
    success: document.getElementById('state-success'),
  };

  const projectTitleEl = document.getElementById('project-title-display');
  const loadingMessageEl = document.getElementById('loading-message');
  const progressFillEl = document.getElementById('progress-fill');
  const progressLabelEl = document.getElementById('progress-label');
  const errorMessageEl = document.getElementById('error-message');
  const successDetailsEl = document.getElementById('success-details');
  const btnExport = document.getElementById('btn-export');
  const btnRetry = document.getElementById('btn-retry');
  const btnAnother = document.getElementById('btn-another');

  // ─── State machine ──────────────────────────────────────────────────────────

  function showState(name) {
    Object.entries(states).forEach(([key, el]) => {
      if (key === name) {
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    });
  }

  function setProgress(current, total, message) {
    if (message) loadingMessageEl.textContent = message;
    if (total > 0) {
      const pct = Math.round((current / total) * 100);
      progressFillEl.style.width = `${pct}%`;
      progressLabelEl.textContent = `${current} / ${total}`;
    } else {
      progressFillEl.style.width = '0%';
      progressLabelEl.textContent = '';
    }
  }

  // ─── Init: check current project state ─────────────────────────────────────

  async function init() {
    try {
      const state = await chrome.runtime.sendMessage({ type: 'GET_PROJECT_STATE' });

      if (state && state.projectId) {
        projectTitleEl.textContent = state.projectTitle || 'ChatGPT Project';
        showState('ready');
      } else {
        showState('idle');
      }
    } catch (err) {
      // Service worker not ready yet or no project
      showState('idle');
    }
  }

  // ─── Event handlers ─────────────────────────────────────────────────────────

  btnExport.addEventListener('click', async () => {
    showState('loading');
    setProgress(0, 0, 'Starting export…');

    try {
      await chrome.runtime.sendMessage({ type: 'START_EXPORT' });
    } catch (err) {
      showState('error');
      errorMessageEl.textContent = err.message || 'Failed to start export.';
    }
  });

  btnRetry.addEventListener('click', () => {
    init();
  });

  btnAnother.addEventListener('click', () => {
    init();
  });

  // ─── Listen for messages from service worker ────────────────────────────────

  chrome.runtime.onMessage.addListener((message) => {
    switch (message.type) {
      case 'EXPORT_PROGRESS': {
        const { step, current, total, message: msg } = message;

        if (step === 'details' && typeof current === 'number' && typeof total === 'number') {
          setProgress(current, total, msg || 'Fetching conversations…');
        } else {
          setProgress(0, 0, msg || 'Working…');
        }

        // Animate indeterminate progress for non-detail steps
        if (step !== 'details') {
          progressFillEl.style.transition = 'none';
          progressFillEl.style.width = '0%';
          setTimeout(() => {
            progressFillEl.style.transition = 'width 1.5s ease';
            progressFillEl.style.width = '85%';
          }, 10);
        }
        break;
      }

      case 'EXPORT_COMPLETE': {
        const { filename, conversationCount, errorCount } = message;
        let details = `${conversationCount} conversation${conversationCount !== 1 ? 's' : ''} exported`;
        if (errorCount > 0) {
          details += ` (${errorCount} failed — see _errors.md)`;
        }
        if (filename) details += `\n${filename}`;
        successDetailsEl.textContent = details;
        showState('success');
        break;
      }

      case 'EXPORT_ERROR': {
        errorMessageEl.textContent = message.error || 'An unexpected error occurred.';
        showState('error');
        break;
      }

      case 'PROJECT_ID_DETECTED': {
        // If we're still on the idle screen when a project gets detected, update
        const isIdle = !states.idle.classList.contains('hidden');
        if (isIdle) {
          projectTitleEl.textContent = message.projectTitle || 'ChatGPT Project';
          showState('ready');
        }
        break;
      }
    }
  });

  // ─── Boot ───────────────────────────────────────────────────────────────────

  init();
})();
