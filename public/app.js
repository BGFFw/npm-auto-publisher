/* NPM Auto Publisher — frontend application (vanilla ES2020, no build step). */
(() => {
  'use strict';

  const PREVIEW_LIMIT = 6;
  const TERMINAL = new Set(['success', 'failed']);
  const PROTECTED_NAMES = new Set(['.npmrc', '.git', 'node_modules', '.ds_store', 'thumbs.db']);
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  const INVALID_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;
  const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
  const STORAGE_KEYS = {
    token: 'nap.npmToken',
    zipPassword: 'nap.zipPassword'
  };
  const RANDOM_GROUPS = [
    'ABCDEFGHJKLMNPQRSTUVWXYZ',
    'abcdefghijkmnopqrstuvwxyz',
    '23456789',
    '!@#$%^&*-_=+?'
  ];

  const svg = (inner) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  const CHECK_SVG = svg('<path d="m20 6-11 11-5-5"></path>');
  const X_SVG = svg('<path d="M18 6 6 18"></path><path d="m6 6 12 12"></path>');
  const ALERT_SVG = svg('<circle cx="12" cy="12" r="9.2"></circle><path d="M12 7.5v5.2"></path><path d="M12 16.4h.01"></path>');
  const INFO_SVG = svg('<circle cx="12" cy="12" r="9.2"></circle><path d="M12 11v5"></path><path d="M12 7.6h.01"></path>');
  const LOCK_SVG = svg('<rect x="4.5" y="10.5" width="15" height="10" rx="2"></rect><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"></path>');
  const ARCHIVE_SVG = svg('<path d="M21 8v13H3V8"></path><path d="M1 3h22v5H1z"></path><path d="M10 12h4"></path>');
  const DOWNLOAD_SVG = svg('<path d="M12 3v12"></path><path d="m7 10 5 5 5-5"></path><path d="M5 21h14"></path>');
  const TRASH_SVG = svg('<path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="m19 6-1 14H6L5 6"></path><path d="M10 11v5"></path><path d="M14 11v5"></path>');
  const REMOVE_SVG = svg('<path d="M18 6 6 18"></path><path d="m6 6 12 12"></path>');

  const $ = (id) => document.getElementById(id);
  const IDS = [
    'publishForm', 'dropzone', 'fileInput', 'folderInput', 'chooseFilesBtn', 'chooseFolderBtn',
    'maxFileSizeHint', 'maxTotalSizeHint', 'uploadSummary', 'uploadCount', 'uploadSize',
    'manifestChip', 'manifestChipIcon', 'manifestChipText', 'clearFilesBtn', 'fileList', 'fileListMore',
    'pkgName', 'pkgVersion', 'registry', 'tag', 'access', 'license', 'description', 'token', 'otp', 'toggleTokenBtn',
    'tokenHint', 'authMethods', 'authModeHint', 'otpWrap', 'zipEnabled', 'zipOptions', 'customPasswordWrap', 'zipPassword', 'toggleZipPasswordBtn',
    'generatePasswordBtn', 'strengthBar', 'strengthLabel', 'randomPasswordNote', 'archiveNamePreview',
    'archiveMetaPreview', 'dryRun', 'publishBtn', 'publishBtnLabel', 'publishSpinner', 'consolePanel',
    'jobBadge', 'consoleIdle', 'consoleActive', 'jobPkg', 'jobMeta', 'jobPercent', 'progressTrack',
    'progressBar', 'stepList', 'resultBox', 'authBox', 'authLink', 'copyAuthLinkBtn', 'logView', 'copyLogsBtn', 'historyBody', 'historyEmpty',
    'historyTableWrap', 'historyCount', 'navHistoryCount', 'refreshHistoryBtn', 'openHelpBtn', 'helpDialog',
    'closeHelpBtn', 'confirmDialog', 'confirmTitle', 'confirmMessage', 'confirmCancelBtn', 'confirmOkBtn',
    'toastContainer', 'serverPill', 'serverPillText', 'publisher', 'history', 'packages',
    'packagesCount', 'loadPackagesBtn', 'deleteSelectedPackagesBtn', 'packagesAccount',
    'packagesEmpty', 'packagesTableWrap', 'packagesBody', 'packagesSelectAll',
    'packageDeleteDialog', 'packageDeleteMessage', 'packageDeleteCancelBtn', 'packageDeleteOkBtn',
    'packageDeleteOtp', 'packageAuthBox', 'packageAuthLink', 'copyPackageAuthLinkBtn'
  ];
  const els = {};
  for (const id of IDS) els[id] = $(id);

  const state = {
    config: {
      defaultRegistry: 'https://registry.npmjs.org/',
      hasEnvToken: false,
      limits: { maxFileSizeMb: 100, maxTotalSizeMb: 300 },
      defaultTag: 'latest',
      defaultAccess: 'public'
    },
    files: new Map(),
    manifest: { status: 'none', data: null, message: '' },
    manifestGen: 0,
    fieldsTouched: new Set(),
    showAllFiles: false,
    serverOnline: false,
    submitting: false,
    activeJobId: null,
    activeJob: null,
    eventSource: null,
    pollTimer: null,
    transportGen: 0,
    logSignature: '',
    notifiedJobs: new Set(),
    history: [],
    historyReqSeq: 0,
    deleteTarget: null,
    deleting: false,
    packages: [],
    packagesUsername: '',
    packagesLoaded: false,
    packagesLoading: false,
    packagesDeleting: false,
    selectedPackages: new Set(),
    pendingPackageDelete: [],
    dragDepth: 0
  };

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
  }

  function formatLogTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function formatDateTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function isTerminal(status) {
    return TERMINAL.has(status);
  }

  function showToast(message, type = 'info', duration = 3800) {
    const toast = make('div', `toast ${type}`);
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    const icon = make('span', 'toast-icon');
    icon.innerHTML = type === 'success' ? CHECK_SVG : type === 'error' ? ALERT_SVG : INFO_SVG;
    const text = make('span', 'toast-text', message);
    toast.append(icon, text);
    while (els.toastContainer.children.length >= 4) {
      els.toastContainer.firstElementChild.remove();
    }
    els.toastContainer.appendChild(toast);
    const ttl = type === 'error' ? Math.max(duration, 5000) : duration;
    setTimeout(() => {
      toast.classList.add('hide');
      setTimeout(() => toast.remove(), 240);
    }, ttl);
  }

  function readStorage(key) {
    try {
      return window.localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  function writeStorage(key, value) {
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    } catch { /* storage may be unavailable (private mode / quota) */ }
  }

  function restoreStoredSecrets() {
    const token = readStorage(STORAGE_KEYS.token);
    if (token) els.token.value = token;
    const zipPassword = readStorage(STORAGE_KEYS.zipPassword);
    if (zipPassword) els.zipPassword.value = zipPassword;
  }

  function legacyCopy(text) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-9999px';
      area.style.left = '-9999px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyText(text, okMessage) {
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch { /* fall through to legacy copy */ }
    if (!ok) ok = legacyCopy(text);
    if (ok) showToast(okMessage || '已复制到剪贴板', 'success', 2400);
    else showToast('复制失败，请手动选择文本后复制', 'error');
  }

  /* ------------------------------------------------------------------ */
  /* Server info                                                         */
  /* ------------------------------------------------------------------ */

  function setServerOnline(online) {
    state.serverOnline = Boolean(online);
    els.serverPill.classList.toggle('offline', !online);
    els.serverPillText.textContent = online ? '服务在线' : '服务离线';
    els.serverPill.title = online ? '本地服务运行正常' : '暂时无法连接本地服务';
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    state.config = {
      ...state.config,
      ...cfg,
      limits: { ...state.config.limits, ...(cfg.limits && typeof cfg.limits === 'object' ? cfg.limits : {}) }
    };
    const limits = state.config.limits;
    els.maxFileSizeHint.textContent = `${limits.maxFileSizeMb} MB`;
    els.maxTotalSizeHint.textContent = `${limits.maxTotalSizeMb} MB`;
    if (!state.fieldsTouched.has('registry') && typeof state.config.defaultRegistry === 'string') {
      els.registry.value = state.config.defaultRegistry;
    }
    if (!state.fieldsTouched.has('tag') && typeof state.config.defaultTag === 'string') {
      els.tag.value = state.config.defaultTag;
    }
    if (!state.fieldsTouched.has('access') && typeof state.config.defaultAccess === 'string') {
      els.access.value = state.config.defaultAccess;
    }
    if (state.config.hasEnvToken) {
      els.tokenHint.textContent = '已检测到服务器环境变量 NPM_TOKEN；此处留空将自动使用它。已填写内容会保存在当前浏览器本地，不会写入历史记录或日志。';
    }
  }

  async function loadServerInfo({ quiet = false } = {}) {
    try {
      const healthRes = await fetch('/api/health', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!healthRes.ok) throw new Error(`HTTP ${healthRes.status}`);
      const health = await healthRes.json();
      if (!health || health.ok !== true) throw new Error('服务健康检查未通过');
      setServerOnline(true);
      try {
        const configRes = await fetch('/api/config', { cache: 'no-store', headers: { Accept: 'application/json' } });
        if (configRes.ok) applyConfig(await configRes.json());
      } catch { /* defaults remain usable */ }
    } catch {
      setServerOnline(false);
      if (!quiet) showToast('无法连接本地服务，请确认服务已启动后刷新页面。', 'error', 5200);
    }
  }

  /* ------------------------------------------------------------------ */
  /* File list, paths and manifest                                       */
  /* ------------------------------------------------------------------ */

  function normalizeFilePath(raw) {
    let value = String(raw ?? '').replace(/\\/g, '/').replace(/\u0000/g, '');
    value = value.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    const segments = [];
    for (const segment of value.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') return null;
      segments.push(segment);
    }
    return segments.length ? segments.join('/') : null;
  }

  function pathProblem(filePath) {
    for (const segment of filePath.split('/')) {
      if (segment.length > 255) return 'invalid';
      if (INVALID_SEGMENT_CHARS.test(segment)) return 'invalid';
      if (/[. ]$/.test(segment)) return 'invalid';
      if (WINDOWS_RESERVED.test(segment)) return 'invalid';
      if (PROTECTED_NAMES.has(segment.toLowerCase())) return 'protected';
    }
    if (filePath.length > 800) return 'invalid';
    return null;
  }

  function stripRootFolder(raw) {
    const value = String(raw || '').replace(/\\/g, '/');
    const index = value.indexOf('/');
    return index >= 0 ? value.slice(index + 1) : value;
  }

  function totalFileSize() {
    let total = 0;
    for (const entry of state.files.values()) total += entry.size;
    return total;
  }

  function fileBadge(filePath) {
    const base = filePath.split('/').pop() || '';
    const lower = base.toLowerCase();
    if (lower === 'package.json' || lower === 'package-lock.json') return { text: 'JSON', cls: 'ft-amber' };
    if (lower === 'dockerfile') return { text: 'DOCK', cls: 'ft-cyan' };
    const dot = lower.lastIndexOf('.');
    const ext = dot > 0 ? lower.slice(dot + 1) : '';
    if (!ext) return { text: 'FILE', cls: 'ft-slate' };
    const map = {
      json: ['JSON', 'ft-amber'], jsonc: ['JSON', 'ft-amber'], json5: ['JSON', 'ft-amber'],
      js: ['JS', 'ft-amber'], mjs: ['JS', 'ft-amber'], cjs: ['JS', 'ft-amber'],
      jsx: ['JSX', 'ft-cyan'], ts: ['TS', 'ft-blue'], tsx: ['TSX', 'ft-blue'], mts: ['TS', 'ft-blue'], cts: ['TS', 'ft-blue'],
      css: ['CSS', 'ft-blue'], scss: ['SCSS', 'ft-pink'], sass: ['SASS', 'ft-pink'], less: ['LESS', 'ft-purple'], styl: ['STYL', 'ft-purple'],
      html: ['HTML', 'ft-red'], htm: ['HTML', 'ft-red'], vue: ['VUE', 'ft-green'], svelte: ['SVEL', 'ft-red'],
      md: ['MD', 'ft-indigo'], mdx: ['MDX', 'ft-indigo'], txt: ['TXT', 'ft-slate'], rst: ['RST', 'ft-slate'], log: ['LOG', 'ft-slate'],
      png: ['IMG', 'ft-green'], jpg: ['IMG', 'ft-green'], jpeg: ['IMG', 'ft-green'], gif: ['IMG', 'ft-pink'], webp: ['IMG', 'ft-green'], svg: ['SVG', 'ft-pink'], ico: ['ICO', 'ft-cyan'], bmp: ['IMG', 'ft-green'], avif: ['IMG', 'ft-green'],
      zip: ['ZIP', 'ft-amber'], tar: ['TAR', 'ft-amber'], gz: ['GZ', 'ft-amber'], tgz: ['TGZ', 'ft-amber'], rar: ['RAR', 'ft-amber'], '7z': ['7Z', 'ft-amber'], bz2: ['BZ2', 'ft-amber'], xz: ['XZ', 'ft-amber'],
      sh: ['SH', 'ft-green'], bash: ['SH', 'ft-green'], bat: ['BAT', 'ft-cyan'], cmd: ['CMD', 'ft-cyan'], ps1: ['PS1', 'ft-blue'],
      yml: ['YML', 'ft-cyan'], yaml: ['YML', 'ft-cyan'], toml: ['TOML', 'ft-cyan'], ini: ['INI', 'ft-slate'], env: ['ENV', 'ft-green'], conf: ['CONF', 'ft-slate'], xml: ['XML', 'ft-amber'],
      py: ['PY', 'ft-blue'], rb: ['RB', 'ft-pink'], go: ['GO', 'ft-cyan'], rs: ['RS', 'ft-amber'], java: ['JAVA', 'ft-purple'], kt: ['KT', 'ft-purple'], php: ['PHP', 'ft-purple'], c: ['C', 'ft-blue'], h: ['H', 'ft-blue'], cpp: ['CPP', 'ft-blue'], hpp: ['HPP', 'ft-blue'], cs: ['CS', 'ft-green'], swift: ['SWFT', 'ft-pink'],
      pdf: ['PDF', 'ft-red'], doc: ['DOC', 'ft-blue'], docx: ['DOC', 'ft-blue'], xls: ['XLS', 'ft-green'], xlsx: ['XLS', 'ft-green'], ppt: ['PPT', 'ft-amber'], pptx: ['PPT', 'ft-amber'],
      mp3: ['AUD', 'ft-purple'], wav: ['AUD', 'ft-purple'], mp4: ['VID', 'ft-pink'], webm: ['VID', 'ft-pink'], mov: ['VID', 'ft-pink'], woff: ['FONT', 'ft-indigo'], woff2: ['FONT', 'ft-indigo'], ttf: ['FONT', 'ft-indigo'], otf: ['FONT', 'ft-indigo'], wasm: ['WASM', 'ft-purple']
    };
    if (map[ext]) return { text: map[ext][0], cls: map[ext][1] };
    return { text: ext.slice(0, 4).toUpperCase(), cls: 'ft-slate' };
  }

  function updateManifestChip() {
    const m = state.manifest;
    if (m.status === 'none') {
      els.manifestChip.hidden = true;
      return;
    }
    els.manifestChip.hidden = false;
    if (m.status === 'ok') {
      els.manifestChip.className = 'manifest-chip';
      els.manifestChipIcon.innerHTML = CHECK_SVG;
      els.manifestChipText.textContent = '已识别 package.json';
      const data = m.data || {};
      els.manifestChip.title = `已读取 package.json${data.name ? `：${data.name}${data.version ? `@${data.version}` : ''}` : ''}，并自动填充发布信息`;
    } else {
      els.manifestChip.className = 'manifest-chip error';
      els.manifestChipIcon.innerHTML = ALERT_SVG;
      els.manifestChipText.textContent = 'package.json 解析失败';
      els.manifestChip.title = m.message || 'package.json 不是合法的 JSON 对象';
    }
  }

  function setLicenseFromManifest(license) {
    let value = '';
    if (typeof license === 'string') value = license.trim();
    else if (license && typeof license === 'object' && typeof license.type === 'string') value = license.type.trim();
    value = value.slice(0, 64);
    for (const option of Array.from(els.license.querySelectorAll('option[data-dynamic-license]'))) option.remove();
    if (!value) {
      els.license.value = 'UNLICENSED';
      return;
    }
    const exists = Array.from(els.license.options).some((option) => option.value === value);
    if (!exists) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = `${value} · 来自 package.json`;
      option.dataset.dynamicLicense = 'true';
      els.license.appendChild(option);
    }
    els.license.value = value;
  }

  function applyManifest(manifest) {
    const touched = state.fieldsTouched;
    if (!touched.has('pkgName')) {
      els.pkgName.value = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : 'my-npm-package';
      clearFieldError(els.pkgName);
    }
    if (!touched.has('pkgVersion')) {
      els.pkgVersion.value = typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '1.0.0';
      clearFieldError(els.pkgVersion);
    }
    if (!touched.has('description')) {
      els.description.value = typeof manifest.description === 'string' ? manifest.description.trim().slice(0, 300) : '';
    }
    if (!touched.has('license')) setLicenseFromManifest(manifest.license);
    updateArchivePreview();
  }

  async function refreshManifest() {
    const generation = ++state.manifestGen;
    const entry = state.files.get('package.json');
    if (!entry) {
      state.manifest = { status: 'none', data: null, message: '' };
      updateManifestChip();
      return;
    }
    if (entry.size > 2 * 1024 * 1024) {
      const message = '根目录 package.json 过大（最多 2 MB）';
      state.manifest = { status: 'error', data: null, message };
      updateManifestChip();
      showToast(message, 'error');
      return;
    }
    let parsed;
    try {
      const text = await entry.file.text();
      if (generation !== state.manifestGen) return;
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('根节点必须是 JSON 对象');
    } catch (error) {
      if (generation !== state.manifestGen) return;
      const message = `根目录 package.json 不是合法的 JSON：${error.message}`;
      state.manifest = { status: 'error', data: null, message };
      updateManifestChip();
      showToast(message, 'error', 5600);
      return;
    }
    if (generation !== state.manifestGen) return;
    state.manifest = { status: 'ok', data: parsed, message: '' };
    applyManifest(parsed);
    updateManifestChip();
  }

  function renderFileList() {
    const count = state.files.size;
    const total = totalFileSize();
    els.uploadSummary.hidden = count === 0;
    els.uploadCount.textContent = String(count);
    els.uploadSize.textContent = formatBytes(total);
    els.fileList.hidden = count === 0;
    if (count === 0) {
      els.fileList.replaceChildren();
      els.fileListMore.hidden = true;
      els.fileListMore.setAttribute('aria-expanded', 'false');
      updateManifestChip();
      return;
    }
    if (count <= PREVIEW_LIMIT) state.showAllFiles = false;
    const entries = Array.from(state.files.values());
    const visible = state.showAllFiles ? entries : entries.slice(0, PREVIEW_LIMIT);
    const fragment = document.createDocumentFragment();
    for (const entry of visible) {
      const li = make('li', 'file-item');
      const badge = fileBadge(entry.path);
      li.appendChild(make('span', `file-type ${badge.cls}`, badge.text));
      const copy = make('div', 'file-copy');
      const pathEl = make('span', 'file-path', entry.path);
      pathEl.title = entry.path;
      copy.append(pathEl, make('span', 'file-size', formatBytes(entry.size)));
      li.appendChild(copy);
      const remove = make('button', 'file-remove');
      remove.type = 'button';
      remove.title = `移除 ${entry.path}`;
      remove.setAttribute('aria-label', `移除 ${entry.path}`);
      remove.dataset.path = entry.path;
      remove.innerHTML = REMOVE_SVG;
      li.appendChild(remove);
      fragment.appendChild(li);
    }
    els.fileList.replaceChildren(fragment);
    els.fileListMore.hidden = count <= PREVIEW_LIMIT;
    els.fileListMore.textContent = state.showAllFiles
      ? `收起，仅显示前 ${PREVIEW_LIMIT} 个`
      : `展开全部 ${count} 个文件（还有 ${count - PREVIEW_LIMIT} 个）`;
    els.fileListMore.setAttribute('aria-expanded', String(state.showAllFiles));
    updateManifestChip();
  }

  function updateFilesUI() {
    renderFileList();
  }

  async function addEntries(rawEntries) {
    if (state.submitting) {
      showToast('任务正在提交中，请稍候…', 'info', 2400);
      return;
    }
    const limits = state.config.limits;
    const maxFileBytes = limits.maxFileSizeMb * 1024 * 1024;
    const maxTotalBytes = limits.maxTotalSizeMb * 1024 * 1024;
    let total = totalFileSize();
    let added = 0;
    let replaced = 0;
    let tooLarge = 0;
    let tooLargeNames = [];
    let totalExceeded = 0;
    let invalid = 0;
    let protectedCount = 0;
    let manifestChanged = false;

    for (const item of rawEntries) {
      const file = item && item.file;
      if (!file) continue;
      const filePath = normalizeFilePath(item.path || file.name);
      if (!filePath) { invalid += 1; continue; }
      const problem = pathProblem(filePath);
      if (problem === 'protected') { protectedCount += 1; continue; }
      if (problem === 'invalid') { invalid += 1; continue; }
      const existing = state.files.get(filePath);
      const nextTotal = total - (existing ? existing.size : 0) + file.size;
      if (file.size > maxFileBytes) {
        tooLarge += 1;
        if (tooLargeNames.length < 2) tooLargeNames.push(filePath);
        continue;
      }
      if (nextTotal > maxTotalBytes) { totalExceeded += 1; continue; }
      state.files.set(filePath, { file, path: filePath, size: file.size });
      total = nextTotal;
      if (existing) replaced += 1; else added += 1;
      if (filePath === 'package.json') manifestChanged = true;
    }

    if (added || replaced) {
      updateFilesUI();
      const parts = [];
      if (added) parts.push(`添加 ${added} 个文件`);
      if (replaced) parts.push(`更新 ${replaced} 个文件`);
      showToast(`已${parts.join('，')}`, 'success', 2600);
    }
    if (tooLarge) {
      showToast(`${tooLarge} 个文件超过单文件大小限制（最多 ${limits.maxFileSizeMb} MB），已跳过${tooLargeNames.length ? `：${tooLargeNames.join('、')}${tooLarge > tooLargeNames.length ? ' 等' : ''}` : ''}`, 'error', 5600);
    }
    if (totalExceeded) showToast(`文件总大小超过上限（最多 ${limits.maxTotalSizeMb} MB），已跳过 ${totalExceeded} 个文件`, 'error', 5400);
    if (invalid) showToast(`${invalid} 个文件因路径不合法已跳过`, 'error', 4800);
    if (protectedCount) showToast(`已跳过 ${protectedCount} 个受限文件（如 .npmrc、.git、node_modules）`, 'info', 4400);
    if (manifestChanged) await refreshManifest();
  }

  async function removeFile(filePath) {
    if (state.submitting) {
      showToast('任务正在提交中，请稍候…', 'info', 2200);
      return;
    }
    if (!state.files.delete(filePath)) return;
    if (state.files.size <= PREVIEW_LIMIT) state.showAllFiles = false;
    updateFilesUI();
    if (filePath === 'package.json') await refreshManifest();
    showToast(`已移除 ${filePath}`, 'info', 2200);
  }

  function clearFiles() {
    if (state.submitting) {
      showToast('任务正在提交中，请稍候…', 'info', 2200);
      return;
    }
    if (!state.files.size) return;
    state.manifestGen += 1;
    state.files.clear();
    state.showAllFiles = false;
    state.manifest = { status: 'none', data: null, message: '' };
    updateFilesUI();
    updateManifestChip();
    showToast('已清空上传列表', 'info', 2400);
  }

  async function collectDropEntry(entry, parentPath, out, stats, isRoot = false) {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      const name = file.name || entry.name || 'file';
      out.push({ file, path: parentPath ? `${parentPath}/${name}` : name });
      return;
    }
    if (entry.isDirectory) {
      if (!isRoot && PROTECTED_NAMES.has(String(entry.name || '').toLowerCase())) {
        stats.skippedDirs += 1;
        return;
      }
      const dirPath = isRoot ? '' : (parentPath ? `${parentPath}/${entry.name}` : entry.name);
      const reader = entry.createReader();
      while (true) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) {
          try {
            await collectDropEntry(child, dirPath, out, stats, false);
          } catch {
            stats.unreadable += 1;
          }
        }
      }
    }
  }

  async function handleDrop(event) {
    event.preventDefault();
    state.dragDepth = 0;
    els.dropzone.classList.remove('dragging');
    if (state.submitting) {
      showToast('任务正在提交中，请稍候…', 'info', 2200);
      return;
    }
    const dt = event.dataTransfer;
    if (!dt) return;
    const items = dt.items ? Array.from(dt.items) : [];
    const roots = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      let entry = null;
      try {
        entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      } catch { entry = null; }
      if (entry) roots.push(entry);
    }
    if (roots.length) {
      const out = [];
      const stats = { skippedDirs: 0, unreadable: 0 };
      for (const root of roots) {
        try {
          await collectDropEntry(root, '', out, stats, true);
        } catch {
          stats.unreadable += 1;
        }
      }
      if (stats.skippedDirs) showToast(`已跳过 ${stats.skippedDirs} 个受限目录（如 node_modules、.git）`, 'info', 3800);
      if (stats.unreadable) showToast('部分文件或目录读取失败，已跳过', 'info', 3600);
      if (out.length) await addEntries(out);
      else if (!stats.skippedDirs && !stats.unreadable) showToast('未检测到可上传的文件', 'info', 2600);
      return;
    }
    const files = dt.files ? Array.from(dt.files) : [];
    if (!files.length) {
      showToast('未检测到可上传的文件', 'info', 2400);
      return;
    }
    await addEntries(files.map((file) => ({ file, path: file.name })));
  }

  /* ------------------------------------------------------------------ */
  /* Field errors, ZIP UI, password and preview                          */
  /* ------------------------------------------------------------------ */

  function setFieldError(input, message) {
    const field = input.closest('.field');
    if (!field) return;
    field.classList.add('invalid');
    input.setAttribute('aria-invalid', 'true');
    let error = field.querySelector('.field-error');
    if (!error) {
      error = document.createElement('span');
      error.className = 'field-error';
      field.appendChild(error);
    }
    error.textContent = message;
    error.hidden = false;
  }

  function clearFieldError(input) {
    const field = input.closest('.field');
    if (!field) return;
    field.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
    const error = field.querySelector('.field-error');
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
  }

  function clearAllErrors() {
    for (const input of [els.pkgName, els.pkgVersion, els.registry, els.tag, els.access, els.token, els.otp, els.zipPassword]) {
      clearFieldError(input);
    }
  }

  function getAuthMode() {
    const checked = document.querySelector('input[name="authMode"]:checked');
    return checked ? checked.value : 'browser';
  }

  function updateAuthUI() {
    const dryRun = Boolean(els.dryRun.checked);
    const totp = !dryRun && getAuthMode() === 'totp';
    els.otpWrap.hidden = !totp;
    els.authMethods.classList.toggle('is-disabled', dryRun);
    for (const radio of els.authMethods.querySelectorAll('input[name="authMode"]')) {
      radio.disabled = dryRun;
    }
    els.otp.required = totp;
    els.otp.setAttribute('aria-required', String(totp));
    if (!totp) clearFieldError(els.otp);
    els.authModeHint.textContent = dryRun
      ? 'Dry Run 仅预检，不会上传，也不会触发双重验证。'
      : '使用指纹、面容、设备 PIN、Passkey 或手机扫码：保持此选项。发布时在右侧控制台点击「打开 npm 验证页面」完成验证，随后会自动继续。';
  }

  function getEncryptionMode() {
    const checked = document.querySelector('input[name="zipEncryption"]:checked');
    return checked ? checked.value : 'random';
  }

  function updateStrength() {
    const password = els.zipPassword.value;
    if (!password) {
      els.strengthBar.className = '';
      els.strengthLabel.textContent = '强度：—';
      return;
    }
    let score = 0;
    if (password.length >= 8) score += 1;
    if (password.length >= 12) score += 1;
    if (password.length >= 16) score += 1;
    const hasLower = /[a-z]/.test(password);
    const hasUpper = /[A-Z]/.test(password);
    const hasDigit = /\d/.test(password);
    const hasSymbol = /[^A-Za-z0-9\s]/.test(password);
    if (hasLower && hasUpper) score += 1;
    if (hasDigit) score += 1;
    if (hasSymbol) score += 1;
    if (password.length >= 12 && hasLower && hasUpper && hasDigit && hasSymbol) score += 1;
    let level = 'weak';
    let label = '强度：较弱';
    if (score >= 5) { level = 'strong'; label = '强度：强'; }
    else if (score >= 3) { level = 'medium'; label = '强度：中等'; }
    els.strengthBar.className = level;
    els.strengthLabel.textContent = label;
  }

  function updateArchivePreview() {
    const name = els.pkgName.value.trim() || 'my-npm-package';
    const version = els.pkgVersion.value.trim() || '1.0.0';
    els.archiveNamePreview.textContent = buildZipFilename(name, version);
    const mode = getEncryptionMode();
    els.archiveMetaPreview.textContent = mode === 'none'
      ? '普通 ZIP · 仅归档发布'
      : mode === 'custom' ? 'AES-256 · 自定义密码' : 'AES-256 · 随机密码';
  }

  function updateZipUI() {
    const enabled = els.zipEnabled.checked;
    els.zipOptions.hidden = !enabled;
    const mode = getEncryptionMode();
    const custom = enabled && mode === 'custom';
    els.customPasswordWrap.hidden = !custom;
    els.randomPasswordNote.hidden = !(enabled && mode === 'random');
    if (custom) {
      updateStrength();
    } else {
      clearFieldError(els.zipPassword);
    }
    updateArchivePreview();
  }

  function randomInt(max) {
    const limit = Math.floor(0x100000000 / max) * max;
    const buffer = new Uint32Array(1);
    let value;
    do {
      window.crypto.getRandomValues(buffer);
      value = buffer[0];
    } while (value >= limit);
    return value % max;
  }

  function generateClientPassword(length = 24) {
    const chars = [];
    for (const group of RANDOM_GROUPS) chars.push(group[randomInt(group.length)]);
    const all = RANDOM_GROUPS.join('');
    while (chars.length < length) chars.push(all[randomInt(all.length)]);
    for (let i = chars.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
  }

  function setInputVisibility(input, button, visible, label) {
    input.type = visible ? 'text' : 'password';
    button.textContent = visible ? '隐藏' : '显示';
    button.setAttribute('aria-label', visible ? `隐藏${label}` : `显示${label}`);
  }

  function sha1Hex(text) {
    const data = new TextEncoder().encode(text);
    const bitLength = data.length * 8;
    const padded = new Uint8Array((((data.length + 8) >> 6) + 1) * 64);
    padded.set(data);
    padded[data.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(padded.length - 4, bitLength >>> 0, false);
    let h0 = 0x67452301;
    let h1 = 0xEFCDAB89;
    let h2 = 0x98BADCFE;
    let h3 = 0x10325476;
    let h4 = 0xC3D2E1F0;
    const w = new Uint32Array(80);
    for (let offset = 0; offset < padded.length; offset += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
      for (let i = 16; i < 80; i += 1) {
        const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (x << 1) | (x >>> 31);
      }
      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      for (let i = 0; i < 80; i += 1) {
        let f;
        let k;
        if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[i]) >>> 0;
        e = d;
        d = c;
        c = ((b << 30) | (b >>> 2)) >>> 0;
        b = a;
        a = temp;
      }
      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
    }
    return [h0, h1, h2, h3, h4].map((value) => value.toString(16).padStart(8, '0')).join('');
  }

  function buildZipFilename(name, version) {
    const base = name.replace(/^@/, '').replace(/\//g, '-');
    const filename = `${base}-${version}.zip`;
    if (filename.length <= 180) return filename;
    const hash = sha1Hex(`${name}@${version}`).slice(0, 8);
    const suffix = `-${version}.zip`;
    const maxBase = Math.max(12, 180 - hash.length - 1 - suffix.length);
    return `${base.slice(0, maxBase)}-${hash}${suffix}`;
  }

  /* ------------------------------------------------------------------ */
  /* Validation                                                          */
  /* ------------------------------------------------------------------ */

  function validPackagePart(part) {
    return Boolean(part) && !part.startsWith('.') && !part.startsWith('_') && /^[a-z0-9._~-]+$/.test(part);
  }

  function isValidPackageName(name) {
    if (!name || name.length > 214) return false;
    if (name.startsWith('@')) {
      const parts = name.slice(1).split('/');
      if (parts.length !== 2) return false;
      if (!validPackagePart(parts[0]) || !validPackagePart(parts[1])) return false;
      return parts[1] !== 'node_modules' && parts[1] !== 'favicon.ico';
    }
    if (name.includes('/')) return false;
    if (!validPackagePart(name)) return false;
    return name !== 'node_modules' && name !== 'favicon.ico';
  }

  function looksLikeSemverRange(value) {
    if (/^(?:v?\d|[*^~<>=])/i.test(value)) return true;
    if (/^(?:x|X)$/.test(value)) return true;
    if (/\s|\|\|/.test(value)) return true;
    return false;
  }

  function validateForm() {
    const errors = [];
    const add = (input, message) => errors.push({ input, message });

    const name = els.pkgName.value.trim();
    if (!name) add(els.pkgName, '请填写包名');
    else if (name.length > 214) add(els.pkgName, '包名过长（最多 214 个字符）');
    else if (!isValidPackageName(name)) add(els.pkgName, '包名不合法，请使用小写字母、数字、连字符等 URL 安全字符；作用域格式为 @scope/name');

    const version = els.pkgVersion.value.trim();
    if (!version) add(els.pkgVersion, '请填写版本号');
    else if (version.length > 64 || !SEMVER_RE.test(version)) add(els.pkgVersion, '版本号不合法，需符合 SemVer（例如 1.0.0 或 1.2.0-beta.1）');

    let registry = '';
    const rawRegistry = els.registry.value.trim();
    if (!rawRegistry) {
      add(els.registry, '请填写 Registry 地址');
    } else {
      try {
        const url = new URL(rawRegistry);
        if (!['http:', 'https:'].includes(url.protocol)) {
          add(els.registry, 'Registry 地址仅支持 http:// 或 https://');
        } else if (url.username || url.password) {
          add(els.registry, 'Registry 地址中请不要包含用户名或密码，请使用 Token 字段认证');
        } else if (url.search || url.hash) {
          add(els.registry, 'Registry 地址请不要包含查询参数或锚点');
        } else {
          url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
          registry = url.href;
        }
      } catch {
        add(els.registry, 'Registry 地址格式不正确');
      }
    }

    const tag = els.tag.value.trim() || 'latest';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag) || looksLikeSemverRange(tag)) {
      add(els.tag, '发布标签不合法，请使用 latest、next、beta 等非版本号字符串');
    }

    const access = els.access.value || 'public';
    if (access === 'restricted' && !name.startsWith('@')) {
      add(els.access, 'restricted 仅适用于 @scope/package 形式的作用域包');
    }

    const token = els.token.value.trim();
    if (token && (token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(token))) {
      add(els.token, 'NPM Token 格式不正确，请检查是否包含空格或换行');
    }
    // 扫码 / 指纹 / Passkey 走浏览器验证，不提交 OTP；只有显式选择验证器动态码且真正发布时才校验。
    const dryRun = Boolean(els.dryRun.checked);
    const authMode = getAuthMode();
    const otp = dryRun || authMode !== 'totp' ? '' : els.otp.value.trim().replace(/[\s-]+/g, '');
    if (!dryRun && authMode === 'totp') {
      if (!otp) add(els.otp, '请填写验证器 App 当前显示的 6 位动态验证码');
      else if (otp.length < 6 || otp.length > 64 || !/^[A-Za-z0-9]+$/.test(otp)) {
        add(els.otp, '验证器动态码格式不正确，请填写 6–64 位数字或字母');
      }
    }

    const zipEnabled = els.zipEnabled.checked;
    const encryption = zipEnabled ? getEncryptionMode() : 'none';
    let password = null;
    if (zipEnabled && encryption === 'custom') {
      const raw = els.zipPassword.value;
      if (raw.length === 0) add(els.zipPassword, '请填写 ZIP 自定义解压密码');
      else if (raw.length > 256) add(els.zipPassword, 'ZIP 解压密码过长（最多 256 个字符）');
      else if (raw.includes('\u0000')) add(els.zipPassword, 'ZIP 解压密码包含不支持的字符');
      else password = raw;
    }

    for (const { input, message } of errors) setFieldError(input, message);
    if (errors.length) {
      const first = errors[0].input;
      first.focus({ preventScroll: true });
      first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return null;
    }

    const config = {
      name,
      version,
      registry,
      tag,
      access,
      license: els.license.value || 'UNLICENSED',
      description: els.description.value.trim().slice(0, 300),
      token,
      otp,
      dryRun,
      zip: { enabled: zipEnabled, encryption }
    };
    if (zipEnabled && encryption === 'custom') config.zip.password = password;
    return config;
  }

  /* ------------------------------------------------------------------ */
  /* Console rendering                                                   */
  /* ------------------------------------------------------------------ */

  function updateSubmitState() {
    const jobBusy = Boolean(state.activeJob && !isTerminal(state.activeJob.status));
    const busy = state.submitting || jobBusy;
    els.publishBtn.disabled = busy;
    els.publishBtn.classList.toggle('is-loading', state.submitting);
    els.publishSpinner.hidden = !state.submitting;
    els.publishBtn.setAttribute('aria-busy', String(busy));
    if (state.submitting) els.publishBtnLabel.textContent = '正在上传…';
    else if (jobBusy) els.publishBtnLabel.textContent = '任务进行中…';
    else els.publishBtnLabel.textContent = els.dryRun.checked ? '开始预检' : '开始发布';
  }

  function renderSteps(job) {
    const fragment = document.createDocumentFragment();
    const steps = Array.isArray(job.steps) ? job.steps : [];
    steps.forEach((step, index) => {
      const status = ['pending', 'running', 'done', 'failed', 'skipped'].includes(step.status) ? step.status : 'pending';
      const li = make('li', `step-item step-${status}`);
      li.dataset.step = step.id || '';
      if (status === 'running') li.setAttribute('aria-current', 'step');
      const marker = make('span', 'step-marker');
      if (status === 'done') marker.innerHTML = CHECK_SVG;
      else if (status === 'failed') marker.innerHTML = X_SVG;
      else if (status === 'running') marker.appendChild(make('span', 'step-spinner'));
      else marker.textContent = status === 'skipped' ? '–' : String(index + 1);
      const body = make('div', 'step-body');
      body.appendChild(make('div', 'step-label', step.label || step.id || ''));
      if (step.detail) body.appendChild(make('div', 'step-detail', step.detail));
      li.append(marker, body);
      fragment.appendChild(li);
    });
    els.stepList.replaceChildren(fragment);
  }

  function renderLogs(job) {
    const logs = Array.isArray(job.logs) ? job.logs : [];
    const last = logs.length ? logs[logs.length - 1] : null;
    const signature = `${job.id}|${logs.length}|${last ? `${last.time}|${last.level}|${last.text}` : ''}`;
    if (signature === state.logSignature) return;
    state.logSignature = signature;
    const view = els.logView;
    const shouldStick = view.scrollHeight === 0 || view.scrollHeight - view.scrollTop - view.clientHeight < 40;
    const fragment = document.createDocumentFragment();
    if (!logs.length) {
      fragment.appendChild(make('div', 'log-empty', '等待日志输出…'));
    } else {
      for (const line of logs) {
        const level = ['info', 'success', 'error', 'warn'].includes(line.level) ? line.level : 'info';
        const row = make('div', `log-line log-${level}`);
        row.append(make('span', 'log-time', formatLogTime(line.time)), make('span', 'log-text', line.text));
        fragment.appendChild(row);
      }
    }
    view.replaceChildren(fragment);
    if (shouldStick) view.scrollTop = view.scrollHeight;
  }

  function addResultStat(parent, label, value, title) {
    const stat = make('div', 'result-stat');
    stat.append(make('span', '', label), make('strong', '', value));
    if (title) stat.title = title;
    parent.appendChild(stat);
  }

  function renderResult(job) {
    const box = els.resultBox;
    if (!isTerminal(job.status)) {
      box.hidden = true;
      box.className = 'result-box';
      box.replaceChildren();
      return;
    }
    const result = job.result || null;
    const failed = job.status === 'failed';
    const dryRun = Boolean(job.config && job.config.dryRun) || Boolean(result && result.dryRun);
    box.hidden = false;
    box.className = `result-box ${failed ? 'result-failed' : dryRun ? 'result-dry' : 'result-success'}`;
    box.replaceChildren();

    const head = make('div', 'result-head');
    const icon = make('div', 'result-icon');
    icon.innerHTML = failed ? ALERT_SVG : CHECK_SVG;
    const copy = make('div', 'result-copy');
    const title = make('div', 'result-title', failed ? '发布失败' : dryRun ? 'Dry Run 预检通过' : '发布成功');
    let subtitle = '';
    if (failed) {
      const failedStep = (job.steps || []).find((step) => step.status === 'failed');
      subtitle = `${job.config.name}@${job.config.version}${failedStep ? ` · 在「${failedStep.label}」阶段中止` : ''}`;
    } else if (result) {
      subtitle = dryRun
        ? `${result.name}@${result.version} · Dry Run 未上传到 Registry`
        : `${result.name}@${result.version} · ${result.registry}`;
    }
    const sub = make('div', 'result-subtitle', subtitle);
    copy.append(title, sub);
    head.append(icon, copy);
    box.appendChild(head);

    if (failed) {
      box.appendChild(make('div', 'result-message', job.error || '发布失败，请查看日志了解详情。'));
    } else if (result) {
      const stats = make('div', 'result-stats');
      addResultStat(stats, '发布文件', `${result.fileCount ?? 0} 个`);
      addResultStat(stats, 'npm 包大小', formatBytes(result.packedSize), `压缩后 ${formatBytes(result.packedSize)} · 解压后 ${formatBytes(result.unpackedSize)}`);
      const archiveText = result.zip ? (result.zip.encrypted ? `${result.zip.encryption || 'AES-256'} 已加密` : 'ZIP · 未加密') : '未生成 ZIP';
      addResultStat(stats, '归档状态', archiveText, result.zip ? result.zip.filename : '直接发布模式');
      box.appendChild(stats);
    }

    const artifact = job.artifact;
    if (artifact && artifact.password) {
      const secret = make('div', 'secret-box');
      const secretHead = make('div', 'secret-head');
      const note = artifact.passwordMode === 'random' ? '随机生成 · 仅本次会话可见' : '自定义密码 · 仅本次会话可见';
      secretHead.append(make('span', '', 'ZIP 解压密码'), make('span', '', note));
      const row = make('div', 'secret-row');
      const code = make('code', '', artifact.password);
      const copyButton = make('button', 'mini-copy', '复制');
      copyButton.type = 'button';
      copyButton.setAttribute('aria-label', '复制 ZIP 解压密码');
      copyButton.addEventListener('click', () => copyText(artifact.password, '解压密码已复制'));
      row.append(code, copyButton);
      secret.append(secretHead, row);
      box.appendChild(secret);
    }

    const actions = make('div', 'result-actions');
    if (artifact && artifact.filename) {
      const link = make('a', 'btn btn-console btn-console-primary');
      link.href = `/api/jobs/${encodeURIComponent(job.id)}/download`;
      link.setAttribute('download', artifact.filename);
      link.innerHTML = `${DOWNLOAD_SVG}<span>下载 ZIP</span>`;
      actions.appendChild(link);
    }
    if (!failed && result && result.published) {
      const install = make('button', 'btn btn-console', '复制安装命令');
      install.type = 'button';
      install.title = `npm install ${result.name}@${result.version}`;
      install.addEventListener('click', () => copyText(`npm install ${result.name}@${result.version}`, '安装命令已复制'));
      actions.appendChild(install);
    }
    if (actions.children.length) box.appendChild(actions);
  }

  function renderAuth(job) {
    const auth = job && job.auth;
    const pending = Boolean(
      auth && auth.state === 'pending' && typeof auth.url === 'string' &&
      /^https?:\/\//i.test(auth.url) && job.status === 'running' && !isTerminal(job.status)
    );
    els.authBox.hidden = !pending;
    if (pending) {
      els.authLink.href = auth.url;
      els.authBox.dataset.authUrl = auth.url;
    } else {
      // The link is transient and may contain a one-time capability; drop it
      // from the DOM as soon as verification completes or the job ends.
      els.authLink.removeAttribute('href');
      delete els.authBox.dataset.authUrl;
    }
  }

  function renderJob(job) {
    els.consoleIdle.hidden = true;
    els.consoleActive.hidden = false;
    const dryRun = Boolean(job.config && job.config.dryRun);
    let badgeText = {
      queued: '排队中',
      running: dryRun ? '预检中' : '发布中',
      success: dryRun ? '预检通过' : '发布成功',
      failed: '发布失败'
    }[job.status] || job.status || '等待任务';
    let badgeClass = job.status || '';
    if (job.status === 'success' && dryRun) badgeClass = 'dry';
    const awaitingAuth = job.status === 'running' && job.auth && job.auth.state === 'pending';
    if (awaitingAuth) {
      badgeText = '等待 npm 验证';
      badgeClass = 'auth';
    }
    els.jobBadge.className = `job-badge ${badgeClass}`;
    els.jobBadge.textContent = badgeText;

    els.jobPkg.textContent = `${job.config.name}@${job.config.version}`;
    const metaParts = [job.config.registry, `tag ${job.config.tag}`];
    if (job.config.zip && job.config.zip.enabled) {
      metaParts.push(job.config.zip.encryption === 'none' ? 'ZIP 未加密' : `ZIP ${job.config.zip.encryption === 'random' ? '随机密码' : '自定义密码'}`);
    } else {
      metaParts.push('直接发布');
    }
    if (dryRun) metaParts.push('Dry Run');
    els.jobMeta.textContent = metaParts.join(' · ');

    const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
    els.jobPercent.textContent = `${progress}%`;
    els.progressBar.style.width = `${progress}%`;
    els.progressTrack.setAttribute('aria-valuenow', String(progress));

    renderSteps(job);
    renderResult(job);
    renderAuth(job);
    renderLogs(job);
  }

  function showIdleConsole() {
    state.activeJobId = null;
    state.activeJob = null;
    state.logSignature = '';
    els.consoleIdle.hidden = false;
    els.consoleActive.hidden = true;
    els.jobBadge.className = 'job-badge';
    els.jobBadge.textContent = '等待任务';
    els.resultBox.hidden = true;
    els.resultBox.className = 'result-box';
    els.resultBox.replaceChildren();
    els.authBox.hidden = true;
    els.authLink.removeAttribute('href');
    delete els.authBox.dataset.authUrl;
    els.logView.replaceChildren();
    els.stepList.replaceChildren();
    els.progressBar.style.width = '0%';
    els.progressTrack.setAttribute('aria-valuenow', '0');
    updateSubmitState();
  }

  function stopJobTransport() {
    state.transportGen += 1;
    if (state.eventSource) {
      try { state.eventSource.close(); } catch { /* ignore */ }
      state.eventSource = null;
    }
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startPolling(jobId) {
    const generation = ++state.transportGen;
    const tick = async () => {
      if (generation !== state.transportGen || state.activeJobId !== jobId) return;
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
        if (generation !== state.transportGen) return;
        if (response.status === 404) {
          stopJobTransport();
          showIdleConsole();
          showToast('任务状态已失效（可能服务已重启），请查看发布记录。', 'error', 5600);
          loadHistory({ notifyError: false });
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (generation !== state.transportGen) return;
        setServerOnline(true);
        if (data && data.job) {
          handleJobUpdate(data.job);
          if (isTerminal(data.job.status)) return;
        }
      } catch {
        if (generation !== state.transportGen) return;
        setServerOnline(false);
      }
      if (generation !== state.transportGen) return;
      state.pollTimer = setTimeout(tick, 900);
    };
    state.pollTimer = setTimeout(tick, 200);
  }

  function startJobTracking(jobId, initialJob) {
    stopJobTransport();
    state.activeJobId = jobId;
    state.activeJob = initialJob;
    state.logSignature = '';
    renderJob(initialJob);
    updateSubmitState();
    if (isTerminal(initialJob.status)) {
      onJobTerminal(initialJob);
      return;
    }
    const generation = ++state.transportGen;
    if (typeof EventSource === 'undefined') {
      startPolling(jobId);
      return;
    }
    let source;
    try {
      source = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
    } catch {
      startPolling(jobId);
      return;
    }
    state.eventSource = source;
    source.addEventListener('job', (event) => {
      if (generation !== state.transportGen) return;
      let job;
      try { job = JSON.parse(event.data); } catch { return; }
      handleJobUpdate(job);
    });
    source.onerror = () => {
      if (generation !== state.transportGen) return;
      try { source.close(); } catch { /* ignore */ }
      if (state.eventSource === source) state.eventSource = null;
      startPolling(jobId);
    };
  }

  function onJobTerminal(job) {
    updateSubmitState();
    loadHistory({ notifyError: false });
    if (job.status === 'success' && !job.config?.dryRun && state.packagesLoaded) {
      loadPackages({ quiet: true });
    }
    if (state.notifiedJobs.has(job.id)) return;
    state.notifiedJobs.add(job.id);
    if (job.status === 'success') {
      const dry = Boolean(job.config && job.config.dryRun);
      showToast(dry ? 'Dry Run 预检通过，未上传到 Registry。' : `发布成功：${job.config.name}@${job.config.version}`, 'success', 4400);
    } else {
      showToast(`发布失败：${job.error || '请查看控制台日志'}`, 'error', 6200);
    }
  }

  function handleJobUpdate(job) {
    if (!job || job.id !== state.activeJobId) return;
    state.activeJob = job;
    renderJob(job);
    if (isTerminal(job.status)) {
      stopJobTransport();
      onJobTerminal(job);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Package admin                                                       */
  /* ------------------------------------------------------------------ */

  function packageRegistry() {
    return els.registry.value.trim() || state.config.defaultRegistry;
  }

  function packageToken() {
    return els.token.value.trim();
  }

  function updatePackagesSelectionUI() {
    const total = state.packages.length;
    const selected = state.selectedPackages.size;
    const busy = state.packagesLoading || state.packagesDeleting;
    els.deleteSelectedPackagesBtn.disabled = selected === 0 || busy;
    els.deleteSelectedPackagesBtn.textContent = state.packagesDeleting
      ? '删除中…'
      : selected ? `删除所选（${selected}）` : '删除所选';
    els.packagesSelectAll.disabled = total === 0 || busy;
    els.packagesSelectAll.checked = total > 0 && selected === total;
    els.packagesSelectAll.indeterminate = selected > 0 && selected < total;
  }

  function renderPackages() {
    const items = state.packages;
    els.packagesCount.textContent = `${items.length} 个包`;
    els.packagesEmpty.hidden = items.length > 0;
    els.packagesTableWrap.hidden = items.length === 0;
    if (state.packagesUsername) {
      els.packagesAccount.hidden = false;
      els.packagesAccount.textContent = `账号：${state.packagesUsername} · Registry：${packageRegistry()}`;
    } else {
      els.packagesAccount.hidden = true;
    }
    els.packagesBody.replaceChildren();
    const names = new Set(items.map((item) => item.name));
    for (const name of [...state.selectedPackages]) {
      if (!names.has(name)) state.selectedPackages.delete(name);
    }
    if (items.length) {
      const fragment = document.createDocumentFragment();
      for (const item of items) {
        const tr = make('tr');
        tr.dataset.packageName = item.name;

        const tdCheck = make('td', 'col-check');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = state.selectedPackages.has(item.name);
        checkbox.setAttribute('aria-label', `选择 ${item.name}`);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) state.selectedPackages.add(item.name);
          else state.selectedPackages.delete(item.name);
          updatePackagesSelectionUI();
        });
        tdCheck.appendChild(checkbox);
        tr.appendChild(tdCheck);

        const tdName = make('td');
        const pkg = make('div', 'hist-pkg');
        const strong = make('strong', '', item.name);
        strong.title = item.name;
        pkg.append(strong, make('span', '', item.publisher ? `by ${item.publisher}` : ''));
        tdName.appendChild(pkg);
        tr.appendChild(tdName);

        const tdVersion = make('td');
        tdVersion.appendChild(make('span', '', item.version || '—'));
        tr.appendChild(tdVersion);

        const tdDesc = make('td');
        const desc = make('div', 'package-desc', item.description || '—');
        desc.title = item.description || '';
        tdDesc.appendChild(desc);
        tr.appendChild(tdDesc);

        const tdDate = make('td');
        tdDate.appendChild(make('span', 'hist-time', item.date ? formatDateTime(item.date) : '—'));
        tr.appendChild(tdDate);

        fragment.appendChild(tr);
      }
      els.packagesBody.appendChild(fragment);
    }
    updatePackagesSelectionUI();
  }

  async function loadPackages({ quiet = false } = {}) {
    if (state.packagesLoading || state.packagesDeleting) return;
    state.packagesLoading = true;
    els.loadPackagesBtn.disabled = true;
    els.loadPackagesBtn.setAttribute('aria-busy', 'true');
    updatePackagesSelectionUI();
    try {
      const response = await fetch('/api/packages/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ registry: packageRegistry(), token: packageToken() })
      });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok) throw new Error((data && data.error) || `加载失败（HTTP ${response.status}）`);
      state.packages = Array.isArray(data && data.items) ? data.items : [];
      state.packagesUsername = data && typeof data.username === 'string' ? data.username : '';
      state.packagesLoaded = true;
      state.selectedPackages.clear();
      renderPackages();
      if (!quiet) showToast(`已加载 ${state.packages.length} 个包`, 'success', 2600);
    } catch (error) {
      showToast(`加载包列表失败：${error.message || '网络错误'}`, 'error', 5400);
    } finally {
      state.packagesLoading = false;
      els.loadPackagesBtn.disabled = false;
      els.loadPackagesBtn.removeAttribute('aria-busy');
      updatePackagesSelectionUI();
    }
  }

  function requestDeletePackages() {
    const names = state.packages
      .filter((item) => state.selectedPackages.has(item.name))
      .map((item) => item.name);
    if (!names.length) return;
    state.pendingPackageDelete = names;
    els.packageDeleteMessage.textContent = `将从 ${packageRegistry()} 永久删除（unpublish）以下 ${names.length} 个包及其全部版本，此操作不可撤销：${names.join('、')}`;
    els.packageDeleteOtp.value = '';
    if (!els.packageDeleteDialog.open) els.packageDeleteDialog.showModal();
  }

  function showPackageAuth(url) {
    if (!url) return;
    els.packageAuthBox.hidden = false;
    els.packageAuthLink.href = url;
    els.packageAuthBox.dataset.authUrl = url;
  }

  function hidePackageAuth() {
    els.packageAuthBox.hidden = true;
    els.packageAuthLink.removeAttribute('href');
    delete els.packageAuthBox.dataset.authUrl;
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function runPackageDeleteTask(name, otp) {
    const response = await fetch('/api/packages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ registry: packageRegistry(), token: packageToken(), name, otp })
    });
    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (!response.ok) throw new Error((data && data.error) || `删除失败（HTTP ${response.status}）`);
    let task = data && data.task;
    const taskId = data && data.taskId;
    if (!task || !taskId) throw new Error('服务器返回了意外的响应');
    let authShown = false;
    while (task.status === 'running' || task.status === 'auth') {
      if (task.status === 'auth' && task.authUrl) {
        showPackageAuth(task.authUrl);
        if (!authShown) {
          authShown = true;
          showToast('等待 npm 身份验证：请在浏览器中用 Passkey 完成验证。', 'info', 4200);
        }
      }
      await wait(800);
      const poll = await fetch(`/api/packages/delete/${encodeURIComponent(taskId)}`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      let pollData = null;
      try { pollData = await poll.json(); } catch { /* handled below */ }
      if (!poll.ok) throw new Error((pollData && pollData.error) || `查询删除状态失败（HTTP ${poll.status}）`);
      task = pollData && pollData.task;
      if (!task) throw new Error('删除任务状态丢失');
    }
    hidePackageAuth();
    return task;
  }

  async function confirmDeletePackages() {
    if (state.packagesDeleting) return;
    const names = state.pendingPackageDelete;
    if (!names.length) return;
    const otp = els.packageDeleteOtp.value.trim();
    if (els.packageDeleteDialog.open) els.packageDeleteDialog.close();
    state.packagesDeleting = true;
    els.packageDeleteOkBtn.disabled = true;
    els.packageDeleteCancelBtn.disabled = true;
    els.packageDeleteOkBtn.textContent = '删除中…';
    updatePackagesSelectionUI();
    const succeeded = [];
    const failed = [];
    try {
      for (const name of names) {
        try {
          const task = await runPackageDeleteTask(name, otp);
          if (task.status === 'success') {
            succeeded.push(name);
            state.selectedPackages.delete(name);
            state.packages = state.packages.filter((item) => item.name !== name);
            renderPackages();
          } else {
            failed.push({ name, message: task.error || '删除失败' });
          }
        } catch (error) {
          failed.push({ name, message: error.message || '删除失败' });
        }
      }
      hidePackageAuth();
      renderPackages();
      if (succeeded.length) {
        const shown = succeeded.length <= 3 ? `：${succeeded.join('、')}` : '';
        showToast(`已删除 ${succeeded.length} 个包${shown}`, 'success', 4200);
      }
      if (failed.length) {
        const shown = failed.slice(0, 2).map((item) => `${item.name}（${item.message}）`).join('；');
        showToast(`${failed.length} 个包删除失败：${shown}${failed.length > 2 ? ' 等' : ''}`, 'error', 6800);
      }
    } finally {
      hidePackageAuth();
      state.packagesDeleting = false;
      els.packageDeleteOkBtn.disabled = false;
      els.packageDeleteCancelBtn.disabled = false;
      els.packageDeleteOkBtn.textContent = '确认删除';
      state.pendingPackageDelete = [];
      updatePackagesSelectionUI();
    }
  }

  /* ------------------------------------------------------------------ */
  /* History                                                             */
  /* ------------------------------------------------------------------ */

  function historyStatus(item) {
    if (item.status === 'failed') return { cls: 'failed', text: '发布失败' };
    if (item.dryRun) return { cls: 'dry', text: '预检通过' };
    return { cls: 'success', text: '发布成功' };
  }

  function renderHistory() {
    const items = state.history;
    els.historyCount.textContent = `${items.length} 条记录`;
    els.navHistoryCount.textContent = String(items.length);
    els.historyEmpty.hidden = items.length > 0;
    els.historyTableWrap.hidden = items.length === 0;
    els.historyBody.replaceChildren();
    if (!items.length) return;
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const tr = make('tr');
      tr.dataset.jobId = item.id;

      const tdStatus = make('td');
      const status = historyStatus(item);
      const badge = make('span', `hist-status ${status.cls}`, status.text);
      if (item.error) badge.title = item.error;
      tdStatus.appendChild(badge);
      tr.appendChild(tdStatus);

      const tdPkg = make('td');
      const pkg = make('div', 'hist-pkg');
      const pkgName = make('strong', '', item.name || '—');
      pkgName.title = item.name || '';
      pkg.append(pkgName, make('span', '', `v${item.version || '—'}${item.tag ? ` · ${item.tag}` : ''}`));
      tdPkg.appendChild(pkg);
      tr.appendChild(tdPkg);

      const tdRegistry = make('td');
      const registry = make('div', 'hist-registry');
      let host = item.registry || '—';
      try { host = new URL(item.registry).host || host; } catch { /* keep raw */ }
      const hostEl = make('strong', '', host);
      hostEl.title = item.registry || '';
      registry.append(hostEl, make('span', '', item.registry || ''));
      tdRegistry.appendChild(registry);
      tdRegistry.title = item.registry || '';
      tr.appendChild(tdRegistry);

      const tdArchive = make('td');
      if (item.artifact) {
        const encrypted = Boolean(item.artifact.encrypted);
        const tag = make('span', `hist-tag ${encrypted ? 'encrypted' : 'zip'}`);
        tag.innerHTML = encrypted ? LOCK_SVG : ARCHIVE_SVG;
        tag.appendChild(document.createTextNode(encrypted ? 'AES-256' : 'ZIP'));
        tag.title = item.artifact.filename || '';
        tdArchive.appendChild(tag);
      } else {
        tdArchive.appendChild(make('span', 'hist-none', '未归档'));
      }
      tr.appendChild(tdArchive);

      const tdTime = make('td');
      const timestamp = item.finishedAt || item.createdAt;
      const timeEl = make('span', 'hist-time', formatDateTime(timestamp));
      const date = new Date(timestamp);
      if (!Number.isNaN(date.getTime())) timeEl.title = date.toLocaleString('zh-CN', { hour12: false });
      tdTime.appendChild(timeEl);
      tr.appendChild(tdTime);

      const tdActions = make('td');
      const actions = make('div', 'hist-actions');
      if (item.artifact) {
        const download = make('a', 'icon-btn');
        download.href = `/api/jobs/${encodeURIComponent(item.id)}/download`;
        download.setAttribute('download', item.artifact.filename || '');
        download.title = '下载 ZIP 归档';
        download.setAttribute('aria-label', `下载 ${item.artifact.filename || 'ZIP 归档'}`);
        download.innerHTML = DOWNLOAD_SVG;
        actions.appendChild(download);
      }
      const remove = make('button', 'icon-btn danger');
      remove.type = 'button';
      remove.title = '删除记录';
      remove.setAttribute('aria-label', `删除 ${item.name || ''} 的发布记录`);
      remove.innerHTML = TRASH_SVG;
      remove.addEventListener('click', () => requestDelete(item));
      actions.appendChild(remove);
      tdActions.appendChild(actions);
      tr.appendChild(tdActions);

      fragment.appendChild(tr);
    }
    els.historyBody.appendChild(fragment);
  }

  async function loadHistory({ notifyError = true } = {}) {
    const sequence = ++state.historyReqSeq;
    try {
      const response = await fetch('/api/history', { cache: 'no-store', headers: { Accept: 'application/json' } });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
      if (sequence !== state.historyReqSeq) return false;
      state.history = Array.isArray(data && data.items) ? data.items : [];
      renderHistory();
      return true;
    } catch (error) {
      if (sequence === state.historyReqSeq && notifyError) {
        showToast(`加载发布记录失败：${error.message || '网络错误'}`, 'error', 5000);
      }
      return false;
    }
  }

  function setRefreshLoading(loading) {
    els.refreshHistoryBtn.disabled = loading;
    const icon = els.refreshHistoryBtn.querySelector('svg');
    if (icon) icon.style.animation = loading ? 'spin 0.8s linear infinite' : '';
  }

  function requestDelete(item) {
    state.deleteTarget = item;
    els.confirmTitle.textContent = '删除发布记录？';
    els.confirmMessage.textContent = `将删除 ${item.name}@${item.version} 的本地记录${item.artifact ? '与保存的 ZIP 归档' : ''}；已发布到 Registry 的包不受影响，此操作不可撤销。`;
    if (!els.confirmDialog.open) els.confirmDialog.showModal();
  }

  async function confirmDelete() {
    const target = state.deleteTarget;
    if (!target || state.deleting) return;
    state.deleting = true;
    els.confirmOkBtn.disabled = true;
    els.confirmCancelBtn.disabled = true;
    const originalLabel = els.confirmOkBtn.textContent;
    els.confirmOkBtn.textContent = '删除中…';
    try {
      const response = await fetch(`/api/history/${encodeURIComponent(target.id)}`, { method: 'DELETE', headers: { Accept: 'application/json' } });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok) throw new Error((data && data.error) || `删除失败（HTTP ${response.status}）`);
      if (els.confirmDialog.open) els.confirmDialog.close();
      showToast('已删除发布记录', 'success', 2600);
      if (state.activeJobId === target.id) {
        stopJobTransport();
        showIdleConsole();
      }
      await loadHistory({ notifyError: true });
    } catch (error) {
      showToast(error.message || '删除失败，请稍后重试', 'error', 5200);
    } finally {
      state.deleting = false;
      els.confirmOkBtn.disabled = false;
      els.confirmCancelBtn.disabled = false;
      els.confirmOkBtn.textContent = originalLabel;
      state.deleteTarget = null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Events and init                                                     */
  /* ------------------------------------------------------------------ */

  function hasFileDrag(event) {
    const types = event.dataTransfer && event.dataTransfer.types;
    return Boolean(types && Array.from(types).includes('Files'));
  }

  function bindEvents() {
    // Field touched tracking and inline error clearing.
    for (const id of ['pkgName', 'pkgVersion', 'registry', 'tag', 'description']) {
      const input = els[id];
      input.addEventListener('input', () => {
        state.fieldsTouched.add(id);
        clearFieldError(input);
        if (id === 'pkgName') clearFieldError(els.access);
        if (id === 'pkgName' || id === 'pkgVersion') updateArchivePreview();
      });
    }
    els.license.addEventListener('change', () => state.fieldsTouched.add('license'));
    for (const button of document.querySelectorAll('.preset-btn[data-registry]')) {
      button.addEventListener('click', () => {
        els.registry.value = button.dataset.registry || '';
        state.fieldsTouched.add('registry');
        clearFieldError(els.registry);
        updateArchivePreview();
        els.registry.focus();
      });
    }
    els.access.addEventListener('change', () => {
      state.fieldsTouched.add('access');
      clearFieldError(els.access);
    });
    els.token.addEventListener('input', () => {
      clearFieldError(els.token);
      writeStorage(STORAGE_KEYS.token, els.token.value.trim());
    });
    els.otp.addEventListener('input', () => clearFieldError(els.otp));
    els.copyAuthLinkBtn.addEventListener('click', () => {
      const url = state.activeJob && state.activeJob.auth && state.activeJob.auth.state === 'pending'
        ? state.activeJob.auth.url
        : '';
      if (url) copyText(url, 'npm 验证链接已复制');
    });
    els.toggleTokenBtn.addEventListener('click', () => {
      setInputVisibility(els.token, els.toggleTokenBtn, els.token.type === 'password', ' Token');
    });

    // Upload.
    els.chooseFilesBtn.addEventListener('click', () => els.fileInput.click());
    els.chooseFolderBtn.addEventListener('click', () => els.folderInput.click());
    els.dropzone.addEventListener('click', (event) => {
      if (event.target.closest('button, input')) return;
      els.fileInput.click();
    });
    els.dropzone.addEventListener('keydown', (event) => {
      if (event.target !== els.dropzone) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.fileInput.click();
      }
    });
    els.fileInput.addEventListener('change', async () => {
      const files = Array.from(els.fileInput.files || []);
      els.fileInput.value = '';
      if (!files.length) return;
      await addEntries(files.map((file) => ({ file, path: file.name })));
    });
    els.folderInput.addEventListener('change', async () => {
      const files = Array.from(els.folderInput.files || []);
      els.folderInput.value = '';
      if (!files.length) {
        showToast('所选文件夹为空，或其中没有可上传的文件。', 'info', 3000);
        return;
      }
      await addEntries(files.map((file) => ({
        file,
        path: stripRootFolder(file.webkitRelativePath || file.name)
      })));
    });
    els.dropzone.addEventListener('dragenter', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      state.dragDepth += 1;
      els.dropzone.classList.add('dragging');
    });
    els.dropzone.addEventListener('dragover', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = state.submitting ? 'none' : 'copy';
      els.dropzone.classList.add('dragging');
    });
    els.dropzone.addEventListener('dragleave', (event) => {
      if (!hasFileDrag(event)) return;
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) els.dropzone.classList.remove('dragging');
    });
    els.dropzone.addEventListener('drop', handleDrop);
    window.addEventListener('dragover', (event) => {
      if (hasFileDrag(event)) event.preventDefault();
    });
    window.addEventListener('drop', (event) => {
      if (!hasFileDrag(event)) return;
      event.preventDefault();
      state.dragDepth = 0;
      els.dropzone.classList.remove('dragging');
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('#dropzone')) return;
      showToast('请将文件拖放到上传区域。', 'info', 2600);
    });
    els.fileList.addEventListener('click', async (event) => {
      const button = event.target.closest('.file-remove');
      if (!button) return;
      await removeFile(button.dataset.path || '');
    });
    els.fileListMore.addEventListener('click', () => {
      state.showAllFiles = !state.showAllFiles;
      renderFileList();
    });
    els.clearFilesBtn.addEventListener('click', clearFiles);

    // 2FA method: passkey/browser verification (default) or authenticator TOTP.
    for (const radio of document.querySelectorAll('input[name="authMode"]')) {
      radio.addEventListener('change', () => {
        clearFieldError(els.otp);
        updateAuthUI();
      });
    }

    // ZIP and password.
    els.zipEnabled.addEventListener('change', updateZipUI);
    for (const radio of document.querySelectorAll('input[name="zipEncryption"]')) {
      radio.addEventListener('change', () => {
        clearFieldError(els.zipPassword);
        updateZipUI();
      });
    }
    els.zipPassword.addEventListener('input', () => {
      clearFieldError(els.zipPassword);
      updateStrength();
      writeStorage(STORAGE_KEYS.zipPassword, els.zipPassword.value);
    });
    els.toggleZipPasswordBtn.addEventListener('click', () => {
      setInputVisibility(els.zipPassword, els.toggleZipPasswordBtn, els.zipPassword.type === 'password', '解压密码');
    });
    els.generatePasswordBtn.addEventListener('click', () => {
      els.zipPassword.value = generateClientPassword(24);
      writeStorage(STORAGE_KEYS.zipPassword, els.zipPassword.value);
      setInputVisibility(els.zipPassword, els.toggleZipPasswordBtn, true, '解压密码');
      clearFieldError(els.zipPassword);
      updateStrength();
      els.zipPassword.focus();
      els.zipPassword.select();
      showToast('已生成 24 位随机密码，请妥善保存。', 'success', 3200);
    });

    // Dry run and submit.
    els.dryRun.addEventListener('change', () => {
      updateAuthUI();
      updateSubmitState();
    });
    els.publishForm.addEventListener('submit', handleSubmit);

    // Console.
    els.copyLogsBtn.addEventListener('click', () => {
      const job = state.activeJob;
      const logs = job && Array.isArray(job.logs) ? job.logs : [];
      if (!logs.length) {
        showToast('暂无日志可复制', 'info', 2200);
        return;
      }
      const text = logs.map((line) => `[${formatLogTime(line.time)}] [${String(line.level || 'info').toUpperCase()}] ${line.text}`).join('\n');
      copyText(text, '日志已复制');
    });

    // History.
    els.refreshHistoryBtn.addEventListener('click', async () => {
      setRefreshLoading(true);
      try { await loadHistory({ notifyError: true }); } finally { setRefreshLoading(false); }
    });
    els.confirmOkBtn.addEventListener('click', confirmDelete);
    els.confirmCancelBtn.addEventListener('click', () => {
      if (!state.deleting && els.confirmDialog.open) els.confirmDialog.close();
    });
    els.confirmDialog.addEventListener('cancel', (event) => {
      if (state.deleting) event.preventDefault();
    });
    els.confirmDialog.addEventListener('click', (event) => {
      if (event.target === els.confirmDialog && !state.deleting) els.confirmDialog.close();
    });
    els.confirmDialog.addEventListener('close', () => {
      if (!state.deleting) state.deleteTarget = null;
    });

    // Help dialog.
    els.openHelpBtn.addEventListener('click', () => {
      if (!els.helpDialog.open) els.helpDialog.showModal();
    });
    els.closeHelpBtn.addEventListener('click', () => {
      if (els.helpDialog.open) els.helpDialog.close();
    });
    els.helpDialog.addEventListener('click', (event) => {
      if (event.target === els.helpDialog) els.helpDialog.close();
    });

    // Package admin.
    els.loadPackagesBtn.addEventListener('click', () => loadPackages());
    els.packagesSelectAll.addEventListener('change', () => {
      if (els.packagesSelectAll.checked) {
        for (const item of state.packages) state.selectedPackages.add(item.name);
      } else {
        state.selectedPackages.clear();
      }
      renderPackages();
    });
    els.deleteSelectedPackagesBtn.addEventListener('click', requestDeletePackages);
    els.packageDeleteOkBtn.addEventListener('click', confirmDeletePackages);
    els.copyPackageAuthLinkBtn.addEventListener('click', () => {
      const url = els.packageAuthBox.dataset.authUrl || '';
      if (url) copyText(url, 'npm 验证链接已复制');
    });
    els.packageDeleteCancelBtn.addEventListener('click', () => {
      if (!state.packagesDeleting && els.packageDeleteDialog.open) els.packageDeleteDialog.close();
    });
    els.packageDeleteDialog.addEventListener('cancel', (event) => {
      if (state.packagesDeleting) event.preventDefault();
    });
    els.packageDeleteDialog.addEventListener('click', (event) => {
      if (event.target === els.packageDeleteDialog && !state.packagesDeleting) els.packageDeleteDialog.close();
    });
    els.packageDeleteDialog.addEventListener('close', () => {
      if (!state.packagesDeleting) state.pendingPackageDelete = [];
    });

    // Navigation highlight.
    let navTicking = false;
    const updateNav = () => {
      const sections = [
        { key: 'publisher', el: els.publisher },
        { key: 'history', el: els.history },
        { key: 'packages', el: els.packages }
      ];
      const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 16;
      let active = 'publisher';
      if (nearBottom) {
        active = 'packages';
      } else {
        for (const section of sections) {
          if (section.el.getBoundingClientRect().top < window.innerHeight * 0.42) active = section.key;
        }
      }
      for (const link of document.querySelectorAll('.nav-link')) {
        link.classList.toggle('active', link.dataset.nav === active);
      }
    };
    window.addEventListener('scroll', () => {
      if (navTicking) return;
      navTicking = true;
      requestAnimationFrame(() => { navTicking = false; updateNav(); });
    }, { passive: true });
    window.addEventListener('resize', updateNav, { passive: true });
    updateNav();
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (state.submitting) return;
    if (state.activeJob && !isTerminal(state.activeJob.status)) {
      showToast('当前发布任务尚未完成，请等待其结束后再提交新任务。', 'info', 3200);
      return;
    }
    if (!state.files.size) {
      showToast('请先上传至少一个文件或文件夹。', 'error', 3400);
      els.dropzone.focus({ preventScroll: true });
      els.dropzone.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    clearAllErrors();
    if (state.manifest.status === 'error') {
      showToast('根目录 package.json 解析失败，请修正或移除后再发布。', 'error', 5200);
      els.manifestChip.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const config = validateForm();
    if (!config) {
      showToast('请检查表单中标红的字段。', 'error', 3400);
      return;
    }
    const formData = new FormData();
    formData.append('config', JSON.stringify(config));
    for (const entry of state.files.values()) formData.append('files', entry.file, entry.path);

    state.submitting = true;
    updateSubmitState();
    try {
      const response = await fetch('/api/publish', { method: 'POST', body: formData, headers: { Accept: 'application/json' } });
      let data = null;
      try { data = await response.json(); } catch { /* handled below */ }
      if (!response.ok) throw new Error((data && data.error) || `提交失败（HTTP ${response.status}）`);
      if (!data || !data.jobId || !data.job) throw new Error('服务器返回了意外的响应');
      // 一次性验证码不可复用；任务已受理后立刻从表单清除，避免被下一次发布误用。
      els.otp.value = '';
      clearFieldError(els.otp);
      showToast('任务已提交，正在处理…', 'info', 2600);
      startJobTracking(data.jobId, data.job);
    } catch (error) {
      const raw = error && error.message ? error.message : '';
      const network = error instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(raw);
      if (network) setServerOnline(false);
      showToast(`提交失败：${network ? '无法连接服务，请确认服务正在运行。' : (raw || '请稍后重试')}`, 'error', 6000);
    } finally {
      state.submitting = false;
      updateSubmitState();
    }
  }

  async function init() {
    bindEvents();
    restoreStoredSecrets();
    updateAuthUI();
    updateZipUI();
    updateArchivePreview();
    updateStrength();
    updateFilesUI();
    updateSubmitState();
    updatePackagesSelectionUI();
    hidePackageAuth();
    await Promise.all([
      loadServerInfo(),
      loadHistory({ notifyError: false })
    ]);
  }

  init();
})();
