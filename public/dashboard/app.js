const TOKEN_KEY = 'qfli_dashboard_token';
const THEME_KEY = 'qfli_dashboard_theme';
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SYNC_BATCH = 64;

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  accountSummary: null,
  projects: [],
  selectedProject: null,
  files: [],
  pendingUploads: [],
  previewFile: null,
  captchaId: '',
  activeTab: 'workbench',
};

const els = {
  globalAlert: document.getElementById('global-alert'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),
  themeToggleIcon: document.getElementById('theme-toggle-icon'),
  themeToggleLabel: document.getElementById('theme-toggle-label'),
  mainNav: document.getElementById('main-nav'),
  adminTabBtn: document.getElementById('admin-tab-btn'),
  sessionControls: document.getElementById('session-controls'),
  userDisplayName: document.getElementById('user-display-name'),
  userRoleBadge: document.getElementById('user-role-badge'),
  refreshAllBtn: document.getElementById('refresh-all-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  authView: document.getElementById('auth-view'),
  workbenchView: document.getElementById('workbench-view'),
  adminView: document.getElementById('admin-view'),
  loginForm: document.getElementById('login-form'),
  loginUsername: document.getElementById('login-username'),
  loginPassword: document.getElementById('login-password'),
  loginCaptchaCode: document.getElementById('login-captcha-code'),
  loginEmailCode: document.getElementById('login-email-code'),
  loginTotpCode: document.getElementById('login-totp-code'),
  loadCaptchaBtn: document.getElementById('load-captcha-btn'),
  captchaPreview: document.getElementById('captcha-preview'),
  oauthOpenBtn: document.getElementById('oauth-open-btn'),
  oauthCodeForm: document.getElementById('oauth-code-form'),
  oauthCodeInput: document.getElementById('oauth-code-input'),
  storageMetrics: document.getElementById('storage-metrics'),
  accountQuotaBadge: document.getElementById('account-quota-badge'),
  accountQuotaBody: document.getElementById('account-quota-body'),
  createProjectForm: document.getElementById('create-project-form'),
  newProjectName: document.getElementById('new-project-name'),
  refreshProjectsBtn: document.getElementById('refresh-projects-btn'),
  projectsList: document.getElementById('projects-list'),
  manifestHeading: document.getElementById('manifest-heading'),
  manifestSubheading: document.getElementById('manifest-subheading'),
  refreshFilesBtn: document.getElementById('refresh-files-btn'),
  deleteProjectBtn: document.getElementById('delete-project-btn'),
  uploadPanel: document.getElementById('upload-panel'),
  uploadPrefix: document.getElementById('upload-prefix'),
  uploadFilesInput: document.getElementById('upload-files-input'),
  uploadFolderInput: document.getElementById('upload-folder-input'),
  uploadSyncBtn: document.getElementById('upload-sync-btn'),
  uploadQueue: document.getElementById('upload-queue'),
  uploadProgressWrap: document.getElementById('upload-progress-wrap'),
  uploadProgressBar: document.getElementById('upload-progress-bar'),
  uploadProgressLabel: document.getElementById('upload-progress-label'),
  uploadResult: document.getElementById('upload-result'),
  fileManifestContainer: document.getElementById('file-manifest-container'),
  filePreviewPanel: document.getElementById('file-preview-panel'),
  previewFilePath: document.getElementById('preview-file-path'),
  previewFileContent: document.getElementById('preview-file-content'),
  downloadPreviewBtn: document.getElementById('download-preview-btn'),
  closePreviewBtn: document.getElementById('close-preview-btn'),
  mintRelayGrantBtn: document.getElementById('mint-relay-grant-btn'),
  refreshRelayBtn: document.getElementById('refresh-relay-btn'),
  relayGrantNotice: document.getElementById('relay-grant-notice'),
  relayStatusBody: document.getElementById('relay-status-body'),
  refreshAdminBtn: document.getElementById('refresh-admin-btn'),
  adminHealthBadge: document.getElementById('admin-health-badge'),
  adminRuntimeMetrics: document.getElementById('admin-runtime-metrics'),
  adminQuotaBadge: document.getElementById('admin-quota-badge'),
  adminQuotaBody: document.getElementById('admin-quota-body'),
  adminCountsGrid: document.getElementById('admin-counts-grid'),
  adminRelayMetrics: document.getElementById('admin-relay-metrics'),
  adminModerationMetrics: document.getElementById('admin-moderation-metrics'),
  adminAuditCount: document.getElementById('admin-audit-count'),
  adminAuditTable: document.getElementById('admin-audit-table'),
};

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showAlert(message, type = 'error') {
  if (!message) {
    els.globalAlert.hidden = true;
    return;
  }
  els.globalAlert.textContent = message;
  els.globalAlert.className = `alert ${type === 'ok' ? 'alert-ok' : 'alert-error'}`;
  els.globalAlert.hidden = false;
}

function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let idx = 0;
  let value = num;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? value : value.toFixed(1)} ${units[idx]}`;
}

function formatTimestamp(value) {
  if (value === undefined || value === null || value === '') return '—';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds || 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

async function apiRequest(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {
    accept: 'application/json',
    'x-client-platform': 'web/1.0',
  };
  if (auth && state.token) {
    headers.authorization = `Bearer ${state.token}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    data = await response.json().catch(() => null);
  }
  if (!response.ok) {
    const err = new Error(data?.error || data?.message || `Request failed (${response.status})`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

function setToken(token) {
  state.token = token || '';
  if (state.token) localStorage.setItem(TOKEN_KEY, state.token);
  else localStorage.removeItem(TOKEN_KEY);
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tab);
  });
  els.workbenchView.hidden = tab !== 'workbench';
  els.adminView.hidden = tab !== 'admin';
  if (tab === 'admin') {
    loadAdminOverview();
  }
}

function showSignedOut() {
  state.accountSummary = null;
  state.projects = [];
  state.selectedProject = null;
  state.files = [];
  els.mainNav.hidden = true;
  els.adminTabBtn.hidden = true;
  els.sessionControls.hidden = true;
  els.workbenchView.hidden = true;
  els.adminView.hidden = true;
  els.authView.hidden = false;
}

function renderQuotaCard(quota, badgeEl, bodyEl) {
  clearNode(bodyEl);
  if (!quota || quota.configured === false || quota.status === 'not_configured') {
    badgeEl.textContent = 'Not Configured';
    badgeEl.className = 'badge badge-neutral';
    bodyEl.appendChild(
      el('div', {
        className: 'empty-state',
        textContent: 'Optional quota service is not configured on this server. Local workspace limits remain active.',
      }),
    );
    return;
  }

  if (quota.status !== 'ok') {
    badgeEl.textContent = 'Unavailable';
    badgeEl.className = 'badge badge-warn';
    bodyEl.appendChild(
      el('div', {
        className: 'empty-state',
        textContent: 'Optional quota service is currently unreachable. Read-only metrics will appear when connectivity recovers.',
      }),
    );
    return;
  }

  badgeEl.textContent = 'Connected';
  badgeEl.className = 'badge badge-ok';
  const summary = quota.summary || {};

  if (Array.isArray(summary.blocks) && summary.blocks.length > 0) {
    const grid = el('div', { className: 'kv-grid' });
    for (const block of summary.blocks) {
      grid.appendChild(
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-key', textContent: String(block.label || block.title || block.key || 'Metric') }),
          el('span', { className: 'kv-val', textContent: String(block.value ?? block.summary ?? '—') }),
        ]),
      );
    }
    bodyEl.appendChild(grid);
    return;
  }

  const entries = Object.entries(summary).filter(([, value]) => value !== null && typeof value !== 'object');
  if (entries.length > 0) {
    const grid = el('div', { className: 'kv-grid' });
    for (const [key, value] of entries.slice(0, 8)) {
      grid.appendChild(
        el('div', { className: 'kv-item' }, [
          el('span', { className: 'kv-key', textContent: key }),
          el('span', { className: 'kv-val', textContent: String(value) }),
        ]),
      );
    }
    bodyEl.appendChild(grid);
  } else {
    bodyEl.appendChild(
      el('pre', { className: 'code-preview', textContent: JSON.stringify(summary, null, 2) }),
    );
  }
}

function renderStorageMetrics(storage) {
  clearNode(els.storageMetrics);
  const limits = storage?.limits || {};
  const tiles = [
    {
      label: 'Projects',
      value: `${storage?.projects ?? 0}`,
      sub: limits.maxProjects ? `Limit: ${limits.maxProjects}` : '',
    },
    {
      label: 'Synced Files',
      value: `${storage?.files ?? 0}`,
      sub: limits.maxFiles ? `Limit: ${limits.maxFiles}` : '',
    },
    {
      label: 'Storage Used',
      value: formatBytes(storage?.bytes || 0),
      sub: limits.maxUserBytes ? `Limit: ${formatBytes(limits.maxUserBytes)}` : '',
    },
  ];
  for (const tile of tiles) {
    els.storageMetrics.appendChild(
      el('div', { className: 'metric-tile' }, [
        el('div', { className: 'metric-label', textContent: tile.label }),
        el('div', { className: 'metric-value', textContent: tile.value }),
        tile.sub ? el('div', { className: 'metric-sub', textContent: tile.sub }) : null,
      ]),
    );
  }
}

function renderProjects() {
  clearNode(els.projectsList);
  if (!state.projects.length) {
    els.projectsList.appendChild(
      el('div', { className: 'empty-state', textContent: 'No synced cloud projects yet. Create one above to begin.' }),
    );
    return;
  }

  for (const project of state.projects) {
    const isSelected = state.selectedProject?.id === project.id;
    const fileCount = typeof project.files === 'number' ? `${project.files} files` : 'Project';
    const metaRight = project.revision || project.version
      ? `rev ${project.revision || project.version}`
      : formatTimestamp(project.updatedAt || project.createdAt);

    const btn = el(
      'button',
      {
        type: 'button',
        className: `project-item${isSelected ? ' is-selected' : ''}`,
        onClick: () => selectProject(project),
      },
      [
        el('div', { className: 'project-item-title', textContent: project.name }),
        el('div', { className: 'project-item-meta' }, [
          el('span', { textContent: fileCount }),
          el('span', { textContent: metaRight }),
        ]),
      ],
    );
    els.projectsList.appendChild(btn);
  }
}

function renderFileManifest() {
  clearNode(els.fileManifestContainer);
  if (!state.selectedProject) {
    els.fileManifestContainer.appendChild(
      el('div', { className: 'empty-state', textContent: 'Select a cloud project to inspect its file manifest.' }),
    );
    return;
  }

  if (!state.files.length) {
    els.fileManifestContainer.appendChild(
      el('div', { className: 'empty-state', textContent: 'This project has no synced files yet. Use the upload panel above to sync files.' }),
    );
    return;
  }

  const table = el('table', {}, [
    el('thead', {}, el('tr', {}, [
      el('th', { textContent: 'File Path' }),
      el('th', { textContent: 'Size' }),
      el('th', { textContent: 'SHA-256' }),
      el('th', { textContent: 'Revision' }),
      el('th', { textContent: 'Last Synced' }),
      el('th', { textContent: 'Actions' }),
    ])),
  ]);

  const tbody = el('tbody');
  for (const file of state.files) {
    const hash = file.sha256 || file.hash || '';
    const shortHash = hash ? `${String(hash).slice(0, 12)}…` : '—';
    const revision = file.revision ?? file.version ?? '—';
    const timestamp = file.updatedAt || file.syncedAt || file.mtime;

    tbody.appendChild(
      el('tr', {}, [
        el('td', { className: 'mono', textContent: file.path }),
        el('td', { textContent: formatBytes(file.size) }),
        el('td', { className: 'mono', title: hash || '', textContent: shortHash }),
        el('td', { textContent: String(revision) }),
        el('td', { textContent: formatTimestamp(timestamp) }),
        el('td', {}, el('div', { className: 'action-group' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Inspect',
            onClick: () => inspectFile(file.path),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-sm',
            textContent: 'Delete',
            onClick: () => deleteFile(file.path),
          }),
        ])),
      ]),
    );
  }

  table.appendChild(tbody);
  els.fileManifestContainer.appendChild(table);
}

function normalizeRelativePath(rawPath) {
  const cleaned = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
  if (!cleaned || cleaned.length > 1024 || cleaned.includes('\0')) return null;
  const parts = cleaned.split('/');
  if (parts.length > 32) return null;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git' || part.length > 255) {
      return null;
    }
  }
  return parts.join('/');
}

async function computeSha256Hex(buffer) {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function queueFilesForUpload(fileList) {
  const prefix = els.uploadPrefix.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const queued = [];
  const rejected = [];

  for (const file of Array.from(fileList || [])) {
    const relRaw = file.webkitRelativePath || file.name;
    const combined = prefix ? `${prefix}/${relRaw}` : relRaw;
    const safePath = normalizeRelativePath(combined);
    if (!safePath) {
      rejected.push(`${relRaw} (unsafe path)`);
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      rejected.push(`${safePath} (exceeds 1 MiB limit)`);
      continue;
    }
    queued.push({ file, path: safePath, size: file.size });
  }

  state.pendingUploads = queued;
  els.uploadSyncBtn.disabled = queued.length === 0;
  clearNode(els.uploadQueue);
  if (queued.length === 0 && rejected.length === 0) {
    els.uploadQueue.hidden = true;
    return;
  }

  els.uploadQueue.hidden = false;
  els.uploadQueue.appendChild(
    el('div', {
      textContent: `Ready to sync ${queued.length} file(s)${rejected.length ? `; skipped ${rejected.length}: ${rejected.join(', ')}` : ''}.`,
    }),
  );
}

async function runUploadSync() {
  if (!state.selectedProject || !state.pendingUploads.length) return;
  els.uploadSyncBtn.disabled = true;
  els.uploadProgressWrap.hidden = false;
  els.uploadResult.hidden = true;
  els.uploadProgressBar.style.width = '5%';
  els.uploadProgressLabel.textContent = 'Reading and encoding files...';

  try {
    const encoded = [];
    const total = state.pendingUploads.length;
    for (let i = 0; i < total; i += 1) {
      const item = state.pendingUploads[i];
      const buffer = await item.file.arrayBuffer();
      const sha256 = await computeSha256Hex(buffer);
      encoded.push({
        path: item.path,
        content: arrayBufferToBase64(buffer),
        sha256,
      });
      const pct = Math.round(((i + 1) / total) * 50);
      els.uploadProgressBar.style.width = `${pct}%`;
      els.uploadProgressLabel.textContent = `Prepared ${i + 1} / ${total} files...`;
    }

    let syncedCount = 0;
    for (let i = 0; i < encoded.length; i += MAX_SYNC_BATCH) {
      const batch = encoded.slice(i, i + MAX_SYNC_BATCH);
      await apiRequest(`/api/cloud/projects/${encodeURIComponent(state.selectedProject.id)}/sync`, {
        method: 'POST',
        body: {
          files: batch.map(({ path, content }) => ({ path, content })),
          deletes: [],
        },
      });
      syncedCount += batch.length;
      const pct = 50 + Math.round((syncedCount / encoded.length) * 50);
      els.uploadProgressBar.style.width = `${pct}%`;
      els.uploadProgressLabel.textContent = `Synced ${syncedCount} / ${encoded.length} files`;
    }

    state.pendingUploads = [];
    els.uploadFilesInput.value = '';
    els.uploadFolderInput.value = '';
    els.uploadQueue.hidden = true;
    els.uploadResult.hidden = false;
    clearNode(els.uploadResult);
    els.uploadResult.appendChild(
      el('div', {
        textContent: `Sync complete: ${syncedCount} file(s) uploaded to ${state.selectedProject.name}.`,
      }),
    );
    showAlert(`Synced ${syncedCount} file(s) successfully.`, 'ok');
    await Promise.all([loadAccountSummary(), loadProjects(), loadProjectFiles(state.selectedProject.id)]);
  } catch (err) {
    showAlert(err.message);
  } finally {
    els.uploadSyncBtn.disabled = state.pendingUploads.length === 0;
  }
}

async function inspectFile(filePath) {
  if (!state.selectedProject) return;
  try {
    const data = await apiRequest(
      `/api/cloud/projects/${encodeURIComponent(state.selectedProject.id)}/file?path=${encodeURIComponent(filePath)}`,
    );
    const binary = atob(data.content || '');
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const decodedText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    state.previewFile = { path: filePath, bytes };
    els.previewFilePath.textContent = filePath;
    els.previewFileContent.textContent = decodedText;
    els.filePreviewPanel.hidden = false;
  } catch (err) {
    showAlert(err.message);
  }
}

async function deleteFile(filePath) {
  if (!state.selectedProject) return;
  try {
    await apiRequest(
      `/api/cloud/projects/${encodeURIComponent(state.selectedProject.id)}/file?path=${encodeURIComponent(filePath)}`,
      { method: 'DELETE' },
    );
    if (state.previewFile?.path === filePath) {
      els.filePreviewPanel.hidden = true;
      state.previewFile = null;
    }
    showAlert(`Deleted ${filePath}.`, 'ok');
    await Promise.all([loadAccountSummary(), loadProjects(), loadProjectFiles(state.selectedProject.id)]);
  } catch (err) {
    showAlert(err.message);
  }
}

async function selectProject(project) {
  state.selectedProject = project;
  els.manifestHeading.textContent = `Project: ${project.name}`;
  els.manifestSubheading.textContent = `Project ID: ${project.id}`;
  els.refreshFilesBtn.hidden = false;
  els.deleteProjectBtn.hidden = false;
  els.uploadPanel.hidden = false;
  els.filePreviewPanel.hidden = true;
  state.previewFile = null;
  renderProjects();
  await loadProjectFiles(project.id);
}

async function loadProjectFiles(projectId) {
  try {
    const data = await apiRequest(`/api/cloud/projects/${encodeURIComponent(projectId)}/files`);
    state.files = Array.isArray(data?.files) ? data.files : [];
    renderFileManifest();
  } catch (err) {
    state.files = [];
    renderFileManifest();
    showAlert(err.message);
  }
}

async function loadProjects() {
  try {
    const data = await apiRequest('/api/cloud/projects');
    state.projects = Array.isArray(data?.items) ? data.items : [];
    if (state.selectedProject) {
      const refreshed = state.projects.find((p) => p.id === state.selectedProject.id);
      state.selectedProject = refreshed || null;
      if (!state.selectedProject) {
        els.manifestHeading.textContent = 'Project File Manifest';
        els.manifestSubheading.textContent = 'Choose a project from the left to view files, revisions, hashes, and upload updates.';
        els.refreshFilesBtn.hidden = true;
        els.deleteProjectBtn.hidden = true;
        els.uploadPanel.hidden = true;
        state.files = [];
        renderFileManifest();
      }
    }
    renderProjects();
  } catch (err) {
    clearNode(els.projectsList);
    els.projectsList.appendChild(
      el('div', { className: 'empty-state', textContent: err.message }),
    );
  }
}

async function loadRelayStatus() {
  clearNode(els.relayStatusBody);

  // Probe optional /api/relay/devices endpoint if exposed; gracefully fall back to dashboard summary.
  let devices = null;
  try {
    const deviceData = await apiRequest('/api/relay/devices');
    if (Array.isArray(deviceData?.items)) devices = deviceData.items;
    else if (Array.isArray(deviceData?.devices)) devices = deviceData.devices;
  } catch (err) {
    if (err.status !== 404 && err.status !== 405 && err.status !== 501) {
      // Non-404 errors (e.g. realname.required or 503) are surfaced cleanly below.
      els.relayStatusBody.appendChild(
        el('p', { className: 'muted small-text', textContent: `Relay device query: ${err.message}` }),
      );
    }
  }

  if (devices && devices.length > 0) {
    const table = el('table', {}, [
      el('thead', {}, el('tr', {}, [
        el('th', { textContent: 'Device / Node' }),
        el('th', { textContent: 'Status' }),
        el('th', { textContent: 'Last Seen' }),
      ])),
    ]);
    const tbody = el('tbody');
    for (const item of devices) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', { textContent: item.name || item.deviceId || item.id || 'Unnamed node' }),
          el('td', {}, el('span', {
            className: `badge ${item.online ? 'badge-ok' : 'badge-neutral'}`,
            textContent: item.online ? 'Online' : (item.status || 'Offline'),
          })),
          el('td', { textContent: formatTimestamp(item.lastSeenAt || item.updatedAt) }),
        ]),
      );
    }
    table.appendChild(tbody);
    els.relayStatusBody.appendChild(table);
    return;
  }

  const relay = state.accountSummary?.relay;
  const infoGrid = el('div', { className: 'kv-grid' }, [
    el('div', { className: 'kv-item' }, [
      el('span', { className: 'kv-key', textContent: 'Relay Service' }),
      el('span', { className: 'kv-val', textContent: relay?.configured ? 'Configured' : 'Not Configured' }),
    ]),
    el('div', { className: 'kv-item' }, [
      el('span', { className: 'kv-key', textContent: 'Active Grants' }),
      el('span', { className: 'kv-val', textContent: String(relay?.activeGrants ?? 0) }),
    ]),
  ]);
  els.relayStatusBody.appendChild(infoGrid);

  const recent = relay?.recentGrants || [];
  if (recent.length > 0) {
    const table = el('table', { className: 'compact-top' }, [
      el('thead', {}, el('tr', {}, [
        el('th', { textContent: 'Audience' }),
        el('th', { textContent: 'Scope' }),
        el('th', { textContent: 'Status' }),
        el('th', { textContent: 'Created' }),
        el('th', { textContent: 'Expires' }),
      ])),
    ]);
    const tbody = el('tbody');
    for (const grant of recent) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', { className: 'mono', textContent: grant.audience }),
          el('td', { className: 'mono', textContent: grant.scope }),
          el('td', {}, el('span', {
            className: `badge ${grant.status === 'active' ? 'badge-ok' : 'badge-neutral'}`,
            textContent: grant.status,
          })),
          el('td', { textContent: formatTimestamp(grant.createdAt) }),
          el('td', { textContent: formatTimestamp(grant.expiresAt) }),
        ]),
      );
    }
    table.appendChild(tbody);
    els.relayStatusBody.appendChild(table);
  } else {
    els.relayStatusBody.appendChild(
      el('div', {
        className: 'empty-state compact-top',
        textContent: 'No active relay device connections or recent grants found.',
      }),
    );
  }
}

async function loadAccountSummary() {
  const summary = await apiRequest('/api/dashboard/account-summary');
  state.accountSummary = summary;

  els.userDisplayName.textContent = summary.user.nickname || summary.user.username || summary.user.id;
  els.userRoleBadge.textContent = summary.user.isAdmin ? 'Admin' : 'User';
  els.userRoleBadge.className = `badge ${summary.user.isAdmin ? 'badge-admin' : 'badge-neutral'}`;
  els.adminTabBtn.hidden = !summary.user.isAdmin;

  renderStorageMetrics(summary.storage);
  renderQuotaCard(summary.quota, els.accountQuotaBadge, els.accountQuotaBody);
  return summary;
}

function renderKvGrid(container, pairs) {
  clearNode(container);
  for (const [key, val] of pairs) {
    container.appendChild(
      el('div', { className: 'kv-item' }, [
        el('span', { className: 'kv-key', textContent: key }),
        el('span', { className: 'kv-val', textContent: val === null || val === undefined ? 'N/A' : String(val) }),
      ]),
    );
  }
}

async function loadAdminOverview() {
  if (!state.accountSummary?.user?.isAdmin) return;
  try {
    const overview = await apiRequest('/api/dashboard/admin/overview');
    els.adminHealthBadge.textContent = overview.runtime?.ok ? 'Healthy' : 'Degraded';
    els.adminHealthBadge.className = `badge ${overview.runtime?.ok ? 'badge-ok' : 'badge-warn'}`;

    renderKvGrid(els.adminRuntimeMetrics, [
      ['Service', `${overview.runtime?.name || 'server'} v${overview.runtime?.version || '?'}`],
      ['Database Driver', overview.runtime?.dbDriver || 'unknown'],
      ['Node Runtime', overview.runtime?.nodeVersion || 'unknown'],
      ['Uptime', formatDuration(overview.runtime?.uptimeSeconds)],
      ['Memory (RSS)', formatBytes(overview.runtime?.memory?.rssBytes)],
      ['Heap Used', formatBytes(overview.runtime?.memory?.heapUsedBytes)],
    ]);

    renderQuotaCard(overview.quotaService, els.adminQuotaBadge, els.adminQuotaBody);

    clearNode(els.adminCountsGrid);
    const countTiles = [
      ['Users', overview.counts?.users],
      ['Active Sessions', overview.counts?.activeSessions],
      ['Cloud Projects', overview.counts?.cloudProjects],
      ['Synced Files', overview.counts?.syncedFiles],
      ['Synced Storage', formatBytes(overview.counts?.syncedBytes)],
      ['Posts', overview.counts?.posts],
      ['Comments', overview.counts?.comments],
    ];
    for (const [label, value] of countTiles) {
      els.adminCountsGrid.appendChild(
        el('div', { className: 'metric-tile' }, [
          el('div', { className: 'metric-label', textContent: label }),
          el('div', { className: 'metric-value', textContent: value === null || value === undefined ? 'N/A' : String(value) }),
        ]),
      );
    }

    renderKvGrid(els.adminRelayMetrics, [
      ['Relay Configured', overview.relay?.configured ? 'Yes' : 'No'],
      ['Active Grants', overview.relay?.activeGrants ?? 0],
      ['Used Grants (24h)', overview.relay?.usedGrants24h ?? 0],
      ['Total Stored Grants', overview.relay?.totalGrants ?? 0],
    ]);

    renderKvGrid(els.adminModerationMetrics, [
      ['Pre-Publish Mode', overview.moderation?.prePublishEnabled === null ? 'N/A' : (overview.moderation.prePublishEnabled ? 'Enabled' : 'Disabled')],
      ['Open Reports', overview.moderation?.openReports],
      ['Pending Posts', overview.moderation?.pendingPosts],
      ['Banned / Muted Users', `${overview.moderation?.bannedUsers ?? 0} / ${overview.moderation?.mutedUsers ?? 0}`],
    ]);

    els.adminAuditCount.textContent = `${overview.audit?.total ?? 0} total (${overview.audit?.last24h ?? 0} in 24h)`;
    clearNode(els.adminAuditTable);
    const recent = overview.audit?.recent || [];
    if (!recent.length) {
      els.adminAuditTable.appendChild(
        el('div', { className: 'empty-state', textContent: 'No recent audit log entries.' }),
      );
    } else {
      const table = el('table', {}, [
        el('thead', {}, el('tr', {}, [
          el('th', { textContent: 'Timestamp' }),
          el('th', { textContent: 'Action' }),
          el('th', { textContent: 'User' }),
          el('th', { textContent: 'Target' }),
          el('th', { textContent: 'Platform' }),
        ])),
      ]);
      const tbody = el('tbody');
      for (const row of recent) {
        tbody.appendChild(
          el('tr', {}, [
            el('td', { textContent: formatTimestamp(row.createdAt) }),
            el('td', { className: 'mono', textContent: row.action }),
            el('td', { textContent: row.username || row.userId || '—' }),
            el('td', { className: 'mono', textContent: row.target || '—' }),
            el('td', { textContent: row.platform || '—' }),
          ]),
        );
      }
      table.appendChild(tbody);
      els.adminAuditTable.appendChild(table);
    }
  } catch (err) {
    showAlert(err.message);
  }
}

async function hydrateAuthenticatedSession() {
  showAlert('');
  try {
    await loadAccountSummary();
    els.authView.hidden = true;
    els.mainNav.hidden = false;
    els.sessionControls.hidden = false;
    const wantAdmin = (state.activeTab === 'admin' || location.hash === '#admin') && state.accountSummary?.user?.isAdmin;
    switchTab(wantAdmin ? 'admin' : 'workbench');
    await Promise.all([loadProjects(), loadRelayStatus()]);
  } catch (err) {
    if (err.status === 401) {
      setToken('');
      showSignedOut();
      return;
    }
    showAlert(err.message);
  }
}

// Event bindings
els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showAlert('');
  try {
    const payload = {
      username: els.loginUsername.value.trim(),
      password: els.loginPassword.value,
    };
    if (state.captchaId) payload.captchaId = state.captchaId;
    if (els.loginCaptchaCode.value.trim()) payload.captchaCode = els.loginCaptchaCode.value.trim();
    if (els.loginEmailCode.value.trim()) payload.emailCode = els.loginEmailCode.value.trim();
    if (els.loginTotpCode.value.trim()) payload.totpCode = els.loginTotpCode.value.trim();

    const result = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: payload,
      auth: false,
    });
    setToken(result.token);
    els.loginPassword.value = '';
    await hydrateAuthenticatedSession();
  } catch (err) {
    showAlert(err.message);
  }
});

els.loadCaptchaBtn.addEventListener('click', async () => {
  showAlert('');
  try {
    const data = await apiRequest('/api/auth/captcha', { auth: false });
    state.captchaId = data.captchaId || data.captcha_id || data.id || '';
    clearNode(els.captchaPreview);
    const imgSrc = data.image || data.captchaImage || data.dataUrl || '';
    if (imgSrc && (imgSrc.startsWith('data:image/') || imgSrc.startsWith('https://'))) {
      els.captchaPreview.appendChild(el('img', { src: imgSrc, alt: 'Verification captcha' }));
    } else {
      els.captchaPreview.appendChild(el('span', { textContent: `Captcha ID: ${state.captchaId || 'ready'}` }));
    }
    els.captchaPreview.hidden = false;
  } catch (err) {
    showAlert(err.message);
  }
});

els.oauthOpenBtn.addEventListener('click', async () => {
  showAlert('');
  try {
    const data = await apiRequest('/api/auth/oauth2/url', { auth: false });
    if (data?.url) window.open(data.url, '_blank', 'noopener,noreferrer');
  } catch (err) {
    showAlert(err.message);
  }
});

els.oauthCodeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = els.oauthCodeInput.value.trim();
  if (!code) return;
  showAlert('');
  try {
    const result = await apiRequest('/api/auth/oauth2/complete', {
      method: 'POST',
      body: { code },
      auth: false,
    });
    setToken(result.token);
    els.oauthCodeInput.value = '';
    await hydrateAuthenticatedSession();
  } catch (err) {
    showAlert(err.message);
  }
});

els.logoutBtn.addEventListener('click', async () => {
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore logout errors if session already expired.
  }
  setToken('');
  showAlert('Signed out.', 'ok');
  showSignedOut();
});

els.refreshAllBtn.addEventListener('click', () => {
  hydrateAuthenticatedSession();
});

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

els.createProjectForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = els.newProjectName.value.trim();
  if (!name) return;
  showAlert('');
  try {
    const created = await apiRequest('/api/cloud/projects', {
      method: 'POST',
      body: { name },
    });
    els.newProjectName.value = '';
    showAlert(`Created project "${created.name}".`, 'ok');
    await Promise.all([loadAccountSummary(), loadProjects()]);
    const match = state.projects.find((p) => p.id === created.id);
    if (match) await selectProject(match);
  } catch (err) {
    showAlert(err.message);
  }
});

els.refreshProjectsBtn.addEventListener('click', () => loadProjects());

els.refreshFilesBtn.addEventListener('click', () => {
  if (state.selectedProject) loadProjectFiles(state.selectedProject.id);
});

els.deleteProjectBtn.addEventListener('click', async () => {
  if (!state.selectedProject) return;
  const target = state.selectedProject;
  try {
    await apiRequest(`/api/cloud/projects/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
    state.selectedProject = null;
    state.files = [];
    showAlert(`Deleted project "${target.name}".`, 'ok');
    await Promise.all([loadAccountSummary(), loadProjects()]);
    renderFileManifest();
  } catch (err) {
    showAlert(err.message);
  }
});

els.uploadFilesInput.addEventListener('change', (e) => queueFilesForUpload(e.target.files));
els.uploadFolderInput.addEventListener('change', (e) => queueFilesForUpload(e.target.files));
els.uploadSyncBtn.addEventListener('click', () => runUploadSync());

els.closePreviewBtn.addEventListener('click', () => {
  els.filePreviewPanel.hidden = true;
  state.previewFile = null;
});

els.downloadPreviewBtn.addEventListener('click', () => {
  if (!state.previewFile) return;
  const blob = new Blob([state.previewFile.bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = state.previewFile.path.split('/').pop() || 'file';
  link.click();
  URL.revokeObjectURL(url);
});

els.refreshRelayBtn.addEventListener('click', async () => {
  await loadAccountSummary();
  await loadRelayStatus();
});

els.mintRelayGrantBtn.addEventListener('click', async () => {
  showAlert('');
  els.relayGrantNotice.hidden = true;
  try {
    const grant = await apiRequest('/api/relay/grants', {
      method: 'POST',
      body: { audience: 'cloudterminal-relay', scope: 'relay.connect' },
    });
    clearNode(els.relayGrantNotice);
    els.relayGrantNotice.appendChild(
      el('div', {
        textContent: `Short-lived relay grant issued (expires ${formatTimestamp(grant.expires_at)}): `,
      }, [el('code', { className: 'mono', textContent: grant.grant })]),
    );
    els.relayGrantNotice.hidden = false;
    await loadAccountSummary();
    await loadRelayStatus();
  } catch (err) {
    showAlert(err.message);
  }
});

els.refreshAdminBtn.addEventListener('click', () => loadAdminOverview());

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
  if (els.themeToggleIcon) {
    els.themeToggleIcon.className = `ak-ico ${next === 'dark' ? 'ak-ico-sun' : 'ak-ico-moon'} is-sm`;
  }
  if (els.themeToggleLabel) {
    els.themeToggleLabel.textContent = next === 'dark' ? 'Light' : 'Dark';
  }
  if (els.themeToggleBtn) {
    els.themeToggleBtn.setAttribute(
      'aria-label',
      next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
    );
  }
}

function initTheme() {
  let saved = '';
  try {
    saved = localStorage.getItem(THEME_KEY) || '';
  } catch {
    saved = '';
  }
  if (saved === 'dark' || saved === 'light') {
    applyTheme(saved);
  } else {
    applyTheme(document.documentElement.dataset.theme || 'light');
  }
}

if (els.themeToggleBtn) {
  els.themeToggleBtn.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });
}

// Boot
initTheme();
if (state.token) {
  hydrateAuthenticatedSession();
} else {
  showSignedOut();
}
