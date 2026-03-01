/**
 * service-worker.js — ChatGPT Project Exporter Background
 *
 * Handles:
 *   - Storing detected project ID/title from content script
 *   - Orchestrating full export: fetch metadata → conversations → details → ZIP → download
 */

'use strict';

const API_BASE = 'https://chatgpt.com/backend-api';
const CONCURRENCY = 3;
const PAGE_SIZE = 50;
const PAGE_DELAY_MS = 300;
const REQUEST_DELAY_MS = 200;
const MAX_RETRIES = 5;

// ─── Message Router ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'PROJECT_ID_DETECTED':
      handleProjectDetected(message, sender);
      sendResponse({ ok: true });
      break;

    case 'PROJECT_ID_CLEARED':
      chrome.storage.session.remove(['projectId', 'projectTitle']);
      sendResponse({ ok: true });
      break;

    case 'GET_PROJECT_STATE':
      chrome.storage.session.get(['projectId', 'projectTitle'], (result) => {
        sendResponse(result);
      });
      return true; // async

    case 'START_EXPORT':
      startExport().catch((err) => {
        broadcastToPopup({ type: 'EXPORT_ERROR', error: err.message || String(err) });
      });
      sendResponse({ ok: true });
      break;

    default:
      break;
  }
});

// ─── Project State ────────────────────────────────────────────────────────────

function handleProjectDetected(message, sender) {
  const { projectId, projectTitle } = message;
  chrome.storage.session.set({ projectId, projectTitle });
}

// ─── Broadcast to popup ───────────────────────────────────────────────────────

function broadcastToPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => { /* popup may be closed */ });
}

// ─── Utility: sleep ───────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Fetch with credentials + exponential backoff ────────────────────────────

async function apiFetch(url, retries = MAX_RETRIES, backoffMs = 1000) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const response = await fetch(url, { credentials: 'include' });

    if (response.ok) return response;

    if (response.status === 401) {
      throw new Error('Not logged in. Please log in to ChatGPT and try again.');
    }

    if (response.status === 429 && attempt < retries) {
      const wait = Math.min(backoffMs * Math.pow(2, attempt), 30000);
      broadcastToPopup({ type: 'EXPORT_PROGRESS', message: `Rate limited — waiting ${wait / 1000}s…` });
      await sleep(wait);
      continue;
    }

    if (response.status === 404) {
      return null; // caller handles 404 fallback
    }

    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  throw new Error(`Max retries exceeded for ${url}`);
}

// ─── Step 1: Fetch project metadata ──────────────────────────────────────────

async function fetchProjectMetadata(projectId) {
  const res = await apiFetch(`${API_BASE}/projects/${projectId}`);
  if (!res) {
    // 404 fallback: return stub
    return { id: projectId, name: 'ChatGPT Project', instructions: null };
  }
  return res.json();
}

// ─── Step 2: Fetch all conversation stubs (paginated) ────────────────────────

async function fetchAllConversations(projectId) {
  let allConvos = [];
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const primaryUrl = `${API_BASE}/projects/${projectId}/conversations?offset=${offset}&limit=${PAGE_SIZE}`;
    let res = await apiFetch(primaryUrl);

    if (!res) {
      // 404 fallback: try /conversations?project_id=
      const fallbackUrl = `${API_BASE}/conversations?project_id=${projectId}&offset=${offset}&limit=${PAGE_SIZE}`;
      res = await apiFetch(fallbackUrl);
      if (!res) break;
    }

    const data = await res.json();
    const items = data.items || data.conversations || [];
    total = data.total ?? items.length;

    allConvos = allConvos.concat(items);
    offset += items.length;

    if (items.length < PAGE_SIZE) break; // last page
    await sleep(PAGE_DELAY_MS);
  }

  return allConvos;
}

// ─── Step 3: Fetch individual conversation details ────────────────────────────

async function fetchConversationDetails(id) {
  const res = await apiFetch(`${API_BASE}/conversation/${id}`);
  if (!res) return null;
  return res.json();
}

async function fetchAllConversationDetails(stubs, onProgress) {
  const results = [];
  const errors = [];

  // Process in batches of CONCURRENCY
  for (let i = 0; i < stubs.length; i += CONCURRENCY) {
    const batch = stubs.slice(i, i + CONCURRENCY);

    const batchResults = await Promise.all(
      batch.map(async (stub, batchIndex) => {
        if (batchIndex > 0) await sleep(REQUEST_DELAY_MS * batchIndex);
        try {
          const detail = await fetchConversationDetails(stub.id);
          return { stub, detail, error: null };
        } catch (err) {
          return { stub, detail: null, error: err.message };
        }
      })
    );

    for (const r of batchResults) {
      if (r.detail) {
        results.push(r);
      } else {
        errors.push({ id: r.stub.id, title: r.stub.title, error: r.error });
      }
    }

    onProgress(Math.min(i + CONCURRENCY, stubs.length), stubs.length);
    await sleep(REQUEST_DELAY_MS);
  }

  return { results, errors };
}

// ─── Step 4: Build linear message thread from conversation graph ──────────────

function buildLinearThread(mapping, currentNodeId) {
  // Walk from the given node up to the root collecting messages
  const messages = [];
  let nodeId = currentNodeId;

  while (nodeId && mapping[nodeId]) {
    const node = mapping[nodeId];
    const msg = node.message;

    if (msg && msg.author && msg.content) {
      const role = msg.author.role;
      const contentType = msg.content.content_type;

      if ((role === 'user' || role === 'assistant') && contentType === 'text') {
        const parts = msg.content.parts || [];
        const text = parts.filter((p) => typeof p === 'string' && p.trim()).join('\n\n');
        if (text) {
          messages.unshift({ role, text, createTime: msg.create_time });
        }
      }
    }

    nodeId = node.parent;
  }

  return messages;
}

function findLeafNode(mapping) {
  // The leaf is the node that is not referenced as a parent by any other node
  const allParents = new Set(Object.values(mapping).map((n) => n.parent).filter(Boolean));
  const leaves = Object.keys(mapping).filter((id) => !allParents.has(id) && mapping[id].message);
  // Return the leaf with the latest create_time
  if (!leaves.length) return null;
  return leaves.sort((a, b) => {
    const ta = mapping[a]?.message?.create_time || 0;
    const tb = mapping[b]?.message?.create_time || 0;
    return tb - ta;
  })[0];
}

// ─── Step 5: Convert conversation to Markdown ─────────────────────────────────

function conversationToMarkdown(detail, stub) {
  const title = detail.title || stub.title || 'Untitled Conversation';
  const createTime = detail.create_time || stub.create_time;
  const dateStr = createTime
    ? new Date(createTime * 1000).toISOString().replace('T', ' ').substring(0, 19)
    : 'Unknown';
  const id = detail.conversation_id || detail.id || stub.id;

  const mapping = detail.mapping || {};
  const currentNode = detail.current_node || findLeafNode(mapping);
  const messages = currentNode ? buildLinearThread(mapping, currentNode) : [];

  let md = `# ${title}\n\n`;
  md += `**Date:** ${dateStr}\n`;
  md += `**Conversation ID:** ${id}\n\n`;
  md += `---\n\n`;

  if (!messages.length) {
    md += '_No messages found in this conversation._\n';
    return md;
  }

  for (const msg of messages) {
    const heading = msg.role === 'user' ? '## You' : '## ChatGPT';
    md += `${heading}\n\n${msg.text}\n\n`;
  }

  return md;
}

// ─── Step 6: Build README.md ──────────────────────────────────────────────────

function buildReadme(metadata, stubs, exportDate, hasInstructions, hasFiles) {
  const title = metadata.name || metadata.title || 'ChatGPT Project';
  let md = `# ${title} — Export\n\n`;
  md += `**Exported:** ${exportDate}\n`;
  md += `**Project ID:** ${metadata.id}\n`;
  md += `**Total Conversations:** ${stubs.length}\n\n`;
  md += `---\n\n`;

  md += `## Contents\n\n`;
  md += `| File | Description |\n`;
  md += `|------|-------------|\n`;
  md += `| \`README.md\` | This file — project metadata and index |\n`;
  if (hasInstructions) {
    md += `| \`project-instructions.md\` | Project system prompt / custom instructions |\n`;
  }
  if (hasFiles) {
    md += `| \`files-manifest.md\` | List of files uploaded to this project |\n`;
  }
  md += `| \`conversations/\` | Individual conversation exports |\n\n`;

  md += `## Conversation Index\n\n`;
  md += `| # | Title | Date |\n`;
  md += `|---|-------|------|\n`;

  stubs.forEach((stub, i) => {
    const num = String(i + 1).padStart(3, '0');
    const t = stub.title || 'Untitled';
    const date = stub.create_time
      ? new Date(stub.create_time * 1000).toISOString().split('T')[0]
      : '—';
    const safeName = safeFilename(t);
    md += `| ${num} | [${t}](conversations/${num}_${safeName}.md) | ${date} |\n`;
  });

  return md;
}

// ─── Step 7: Helper — safe filename ──────────────────────────────────────────

function safeFilename(title) {
  return title
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .substring(0, 60);
}

// ─── Step 8: Assemble ZIP via offscreen document ──────────────────────────────

async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (existingContexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Generate ZIP file blob for download',
  });
}

async function generateZipBlob(files) {
  await ensureOffscreenDocument();

  return new Promise((resolve, reject) => {
    const listener = (message) => {
      if (message.type === 'ZIP_READY') {
        chrome.runtime.onMessage.removeListener(listener);
        resolve(message.blobUrl);
      } else if (message.type === 'ZIP_ERROR') {
        chrome.runtime.onMessage.removeListener(listener);
        reject(new Error(message.error));
      }
    };
    chrome.runtime.onMessage.addListener(listener);

    chrome.runtime.sendMessage({ type: 'GENERATE_ZIP', files });
  });
}

async function closeOffscreenDocument() {
  try {
    await chrome.offscreen.closeDocument();
  } catch (_) { /* already closed */ }
}

// ─── Main Export Orchestration ────────────────────────────────────────────────

async function startExport() {
  // Get stored project state
  const state = await chrome.storage.session.get(['projectId', 'projectTitle']);
  const { projectId, projectTitle } = state;

  if (!projectId) {
    throw new Error('No project detected. Navigate to a ChatGPT Project and try again.');
  }

  broadcastToPopup({ type: 'EXPORT_PROGRESS', step: 'metadata', message: 'Fetching project metadata…' });

  // Step 1: Project metadata
  let metadata;
  try {
    metadata = await fetchProjectMetadata(projectId);
  } catch (err) {
    metadata = { id: projectId, name: projectTitle || 'ChatGPT Project', instructions: null };
  }

  broadcastToPopup({ type: 'EXPORT_PROGRESS', step: 'conversations', message: 'Fetching conversation list…' });

  // Step 2: Conversation list
  const stubs = await fetchAllConversations(projectId);

  if (!stubs.length) {
    throw new Error('This project has no conversations to export.');
  }

  broadcastToPopup({
    type: 'EXPORT_PROGRESS',
    step: 'details',
    message: `Fetching ${stubs.length} conversations…`,
    current: 0,
    total: stubs.length,
  });

  // Step 3: Conversation details
  const { results, errors } = await fetchAllConversationDetails(stubs, (current, total) => {
    broadcastToPopup({
      type: 'EXPORT_PROGRESS',
      step: 'details',
      message: `Fetching conversations…`,
      current,
      total,
    });
  });

  broadcastToPopup({ type: 'EXPORT_PROGRESS', step: 'building', message: 'Building Markdown files…' });

  // Step 4-5: Build file contents
  const exportDate = new Date().toISOString().replace('T', ' ').substring(0, 10);
  const files = {};

  // Conversation markdown files
  results.forEach(({ stub, detail }, i) => {
    const num = String(i + 1).padStart(3, '0');
    const safeName = safeFilename(stub.title || detail.title || 'Untitled');
    const filename = `conversations/${num}_${safeName}.md`;
    files[filename] = conversationToMarkdown(detail, stub);
  });

  // Project instructions
  const instructions = metadata.instructions || metadata.project_instructions || null;
  const hasInstructions = Boolean(instructions);
  if (hasInstructions) {
    let instrMd = `# Project Instructions\n\n`;
    instrMd += `**Project:** ${metadata.name || 'ChatGPT Project'}\n\n`;
    instrMd += `---\n\n`;
    instrMd += instructions;
    files['project-instructions.md'] = instrMd;
  }

  // Files manifest
  const uploadedFiles = metadata.files || metadata.uploaded_files || null;
  const hasFiles = Boolean(uploadedFiles && uploadedFiles.length);
  if (hasFiles) {
    let filesMd = `# Uploaded Files\n\n`;
    filesMd += `| Name | Size | Type |\n`;
    filesMd += `|------|------|------|\n`;
    for (const f of uploadedFiles) {
      filesMd += `| ${f.name || '—'} | ${f.size || '—'} | ${f.mime_type || f.type || '—'} |\n`;
    }
    files['files-manifest.md'] = filesMd;
  }

  // Errors file
  if (errors.length) {
    let errMd = `# Export Errors\n\n`;
    errMd += `The following conversations could not be exported:\n\n`;
    errMd += `| ID | Title | Error |\n`;
    errMd += `|----|-------|-------|\n`;
    for (const e of errors) {
      errMd += `| ${e.id} | ${e.title || '—'} | ${e.error} |\n`;
    }
    files['_errors.md'] = errMd;
  }

  // README (built last so it has accurate info)
  files['README.md'] = buildReadme(metadata, stubs, exportDate, hasInstructions, hasFiles);

  broadcastToPopup({ type: 'EXPORT_PROGRESS', step: 'zipping', message: 'Creating ZIP file…' });

  // Step 6: Generate ZIP
  const blobUrl = await generateZipBlob(files);

  // Step 7: Trigger download
  const projectName = safeFilename(metadata.name || projectTitle || 'ChatGPT-Project');
  const zipFilename = `${projectName}_${exportDate}.zip`;

  await new Promise((resolve, reject) => {
    chrome.downloads.download({ url: blobUrl, filename: zipFilename, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(downloadId);
      }
    });
  });

  // Clean up offscreen doc
  await closeOffscreenDocument();

  broadcastToPopup({
    type: 'EXPORT_COMPLETE',
    filename: zipFilename,
    conversationCount: results.length,
    errorCount: errors.length,
  });
}
