// Terminated User Access Auditor - Fast & Frame-Aware MV3 Service Worker

const DEFAULT_SITES = [
  {
    id: 'site_1',
    index: 1,
    name: 'Shutterstock Inc Person',
    url: '',
    mode: 'user_groups_ctrlf',
    description: 'Upper search bar ("Search for people, apps...") → Select user → Groups tab → Ctrl+F "reporting" & "tableau"'
  },
  {
    id: 'site_2',
    index: 2,
    name: 'PagerDuty',
    url: '',
    mode: 'email_search',
    description: 'Locate "Find a user by email or name" → Paste email & search → Screenshot'
  },
  {
    id: 'site_3',
    index: 3,
    name: 'M365 Admin Center',
    url: '',
    mode: 'email_search',
    description: 'Locate Active Users search field → Paste email & search → Screenshot'
  },
  {
    id: 'site_4',
    index: 4,
    name: 'Lucidchart',
    url: '',
    mode: 'email_search',
    description: 'Locate "Search current view" → Paste email & search → Screenshot'
  },
  {
    id: 'site_5',
    index: 5,
    name: 'Bigstock Admin',
    url: '',
    mode: 'email_column_search',
    description: 'Locate Email column field → Paste email & search → Screenshot'
  },
  {
    id: 'site_6',
    index: 6,
    name: 'Google Sheet',
    url: '',
    mode: 'ctrlf_sheet',
    description: 'Press Ctrl+F & search for terminated user email → Screenshot'
  }
];

const DEFAULT_CONFIG = {
  userEmail: '',
  keyword1: 'reporting',
  keyword2: 'tableau',
  pageLoadWaitSec: 1,
  autoDownloadScreenshots: false,
  sites: DEFAULT_SITES
};

async function purgeLegacyBarsAndRefreshTabs() {
  try {
    const allTabs = await chrome.tabs.query({});
    for (const t of allTabs) {
      if (!t.id || !t.url || !/^https?:\/\//i.test(t.url)) continue;
      chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          document.querySelectorAll('#tua-helper-bar').forEach(el => el.remove());
        }
      }).catch(() => {});
      ensureContentScriptReady(t.id).catch(() => {});
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(async () => {
  const { auditConfig } = await chrome.storage.local.get('auditConfig');
  if (!auditConfig) {
    await chrome.storage.local.set({
      auditConfig: DEFAULT_CONFIG,
      auditResults: [],
      auditRunState: { running: false, statusText: 'Ready', progress: 0, total: 6 }
    });
  }
  await chrome.storage.local.set({ showHelperBar: false });
  await purgeLegacyBarsAndRefreshTabs();
});

chrome.runtime.onStartup.addListener(() => {
  purgeLegacyBarsAndRefreshTabs();
});

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isM365Site(site) {
  if (!site) return false;
  if (site.id === 'site_3') return true;
  const u = (site.url || '').toLowerCase();
  const n = (site.name || '').toLowerCase();
  return (
    n.includes('m365') ||
    n.includes('microsoft') ||
    u.includes('microsoft.com') ||
    u.includes('cloud.microsoft') ||
    u.includes('office.com') ||
    u.includes('office365.com')
  );
}

function isMicrosoftSsoRedirectUrl(url = '') {
  const u = url.toLowerCase();
  return (
    u.includes('login.microsoftonline.com') ||
    u.includes('login.live.com') ||
    u.includes('autologon.microsoftazuread-sso.com') ||
    u.includes('device.login.microsoftonline.com')
  );
}

async function captureVisibleTabWithRetry(windowId, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch (err) {
      lastErr = err;
      await sleep(550);
    }
  }
  throw lastErr || new Error('Failed to capture tab screenshot');
}

async function updateRunState(patch) {
  const { auditRunState = {} } = await chrome.storage.local.get('auditRunState');
  const nextState = { ...auditRunState, ...patch, updatedAt: new Date().toISOString() };
  await chrome.storage.local.set({ auditRunState: nextState });
  await chrome.action.setBadgeText({
    text: nextState.running ? `${nextState.progress || 1}/${nextState.total || 6}` : ''
  });
  await chrome.action.setBadgeBackgroundColor({ color: '#0284c7' });
}

async function appendAuditResult(entry) {
  const { auditResults = [] } = await chrome.storage.local.get('auditResults');
  const newItem = {
    id: `res_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    capturedAt: new Date().toISOString(),
    ...entry
  };
  const existingIdx = entry.siteIndex > 0
    ? auditResults.findIndex(r => r.siteIndex === entry.siteIndex && r.stepLabel === entry.stepLabel)
    : -1;
  if (existingIdx >= 0) {
    auditResults[existingIdx] = newItem;
  } else {
    auditResults.push(newItem);
  }
  await chrome.storage.local.set({ auditResults });
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') {
        return tab;
      }
    } catch (_) {
      break;
    }
    await sleep(140);
  }
  return chrome.tabs.get(tabId).catch(() => null);
}

async function ensureContentScriptReady(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'PING_CONTENT' });
    if (ping?.ok) return true;
  } catch (_) {}

  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content/content.css']
    });
  } catch (_) {}

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/content.js']
    });
    await sleep(80);
    return true;
  } catch (_) {
    return false;
  }
}

async function pasteEmailInMatchingFrameInput(
  tabId,
  email,
  preferUpperPeopleSearch = false,
  preferEmailColumn = false,
  isM365 = false,
  progressInfo = null
) {
  const start = Date.now();
  const maxWaitMs = isM365 ? 60000 : 25000;
  let mainRes = null;
  let lastStatusUpdate = 0;

  // Retry loop handles SSO redirects (like M365 login.microsoftonline.com -> admin.microsoft.com / admin.cloud.microsoft)
  // and returns immediately on the first attempt as soon as the search input is found and searched!
  while (Date.now() - start < maxWaitMs) {
    await waitForTabComplete(tabId, isM365 ? 20000 : 10000);

    if (isM365) {
      const curTab = await chrome.tabs.get(tabId).catch(() => null);
      if (progressInfo && Date.now() - lastStatusUpdate > 2800) {
        lastStatusUpdate = Date.now();
        const elapsedSec = Math.round((Date.now() - start) / 1000);
        await updateRunState({
          running: true,
          progress: progressInfo.progress,
          total: progressInfo.total,
          statusText: `[${progressInfo.progress}/${progressInfo.total}] ${progressInfo.siteName}: Waiting for Active Users page to finish loading... (${elapsedSec}s)`
        });
      }
      if (curTab?.url && isMicrosoftSsoRedirectUrl(curTab.url)) {
        await sleep(500);
        continue;
      }
    }

    await ensureContentScriptReady(tabId);

    mainRes = await chrome.tabs.sendMessage(tabId, {
      type: 'LOCATE_AND_PASTE_EMAIL',
      email,
      preferUpperPeopleSearch,
      preferEmailColumn,
      isM365,
      maxPollMs: isM365 ? 2500 : 12000
    }).catch(() => null);

    if (mainRes?.foundInput) {
      return mainRes;
    }

    if (isM365 && mainRes?.stillLoading) {
      await sleep(350);
      continue;
    }

    // Also check all sub-frames in case the search box is inside an iframe (e.g. PagerDuty / Lucidchart)
    let foundInSubFrame = false;
    try {
      const frameResults = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        args: [email, preferUpperPeopleSearch, preferEmailColumn, isM365],
        func: (userEmail, isUpperPeople, isEmailCol, m365Mode) => {
          const host = location.hostname.toLowerCase();
          const onM365 = m365Mode || host.includes('microsoft.com') || host.includes('cloud.microsoft');
          if (onM365 && (host.includes('microsoftonline.com') || host.includes('login.live.com'))) {
            return false;
          }

          const inputs = Array.from(document.querySelectorAll(
            'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="password"]), [role="searchbox"], [role="combobox"]'
          )).filter(el => {
            if (el.id === 'tua-ctrlf-input' || el.disabled || el.readOnly) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 20 || r.height <= 10) return false;
            if (onM365) {
              if (r.top < 68) return false;
              if (window.innerWidth > 760 && r.left < 225) return false;
              if (el.closest && el.closest('nav, [role="navigation"], #O365_Header, #O365_SearchBoxContainer, [role="banner"]')) {
                return false;
              }
            }
            return true;
          });

          let target = null;
          for (const el of inputs) {
            const desc = (
              (el.getAttribute('placeholder') || '') + ' ' +
              (el.getAttribute('aria-label') || '') + ' ' +
              (el.getAttribute('title') || '') + ' ' +
              (el.getAttribute('name') || '') + ' ' +
              (el.getAttribute('id') || '')
            ).toLowerCase();

            if (onM365 && (desc.includes('navigation') || desc.includes('copilot'))) {
              continue;
            }

            if (isEmailCol && (desc.includes('email') || desc.includes('e-mail') || el.getAttribute('type') === 'email')) {
              target = el;
              break;
            }
            if (
              desc.includes('search current view') ||
              desc.includes('find a user by email') ||
              desc.includes('by email or name') ||
              desc.includes('find a user') ||
              desc.includes('search active users') ||
              desc.includes('search for people') ||
              desc.includes('people, apps') ||
              desc.includes('people,apps')
            ) {
              target = el;
              break;
            }
          }

          if (!target) return false;

          target.focus();
          target.click();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) {
            setter.call(target, '');
            target.dispatchEvent(new Event('input', { bubbles: true }));
            setter.call(target, userEmail);
          } else {
            target.value = userEmail;
          }
          target.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: userEmail }));
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: userEmail }));
          target.dispatchEvent(new Event('change', { bubbles: true }));

          if (!isUpperPeople) {
            const enterOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
            target.dispatchEvent(new KeyboardEvent('keydown', enterOpts));
            target.dispatchEvent(new KeyboardEvent('keypress', enterOpts));
            target.dispatchEvent(new KeyboardEvent('keyup', enterOpts));
          }
          return true;
        }
      });
      foundInSubFrame = (frameResults || []).some(r => r?.result === true);
    } catch (_) {}

    if (foundInSubFrame) {
      await sleep(isM365 ? 2500 : 800);
      return { foundInput: true };
    }

    await sleep(350);
  }

  return mainRes;
}

async function captureTabEvidence({ tabId, siteName, siteIndex, stepLabel, activeQuery, email, hideCtrlFOverlay = false, autoDownload = false, isM365 = false }) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await sleep(120);

  let details = {
    url: tab?.url || '',
    title: tab?.title || siteName,
    emailChecked: email,
    emailFound: false,
    accessVerdict: 'Captured Screenshot',
    reportingMatchCount: 0,
    tableauMatchCount: 0,
    extractedRows: []
  };

  try {
    const prep = await chrome.tabs.sendMessage(tabId, {
      type: 'PREPARE_FOR_SCREENSHOT',
      email,
      hideCtrlFOverlay,
      isM365
    });
    if (prep?.details) {
      details = prep.details;
    }
  } catch (_) {}

  await sleep(80);
  const screenshotDataUrl = await captureVisibleTabWithRetry(tab.windowId);

  try {
    await chrome.tabs.sendMessage(tabId, { type: 'RESTORE_AFTER_SCREENSHOT' });
  } catch (_) {}

  const safeSite = (siteName || `Site_${siteIndex}`).replace(/[^a-z0-9]+/gi, '_');
  const safeStep = (stepLabel || 'check').replace(/[^a-z0-9]+/gi, '_');
  const safeUser = (email || 'user').split('@')[0].replace(/[^a-z0-9]+/gi, '_');
  const filename = `Audit_${siteIndex}_${safeSite}_${safeStep}_${safeUser}.png`;

  if (autoDownload && screenshotDataUrl) {
    try {
      await chrome.downloads.download({
        url: screenshotDataUrl,
        filename: `Terminated_Access_Audit/${filename}`,
        saveAs: false
      });
    } catch (_) {}
  }

  const entry = {
    siteIndex,
    siteName,
    stepLabel,
    activeQuery,
    filename,
    screenshotDataUrl,
    details
  };

  await appendAuditResult(entry);
  return entry;
}

async function runSingleSiteOnTab(site, tabId, config, progressIndex, totalSites) {
  const email = (config.userEmail || '').trim();
  const kw1 = (config.keyword1 || 'reporting').trim();
  const kw2 = (config.keyword2 || 'tableau').trim();
  const isM365 = isM365Site(site);
  const settleMs = Math.max(250, (Number(config.pageLoadWaitSec) || 1) * 500);
  const autoDownload = Boolean(config.autoDownloadScreenshots);

  await chrome.tabs.update(tabId, { active: true });
  await waitForTabComplete(tabId, isM365 ? 20000 : 12000);
  await ensureContentScriptReady(tabId);
  await sleep(settleMs);

  if (site.mode === 'user_groups_ctrlf') {
    await updateRunState({
      running: true,
      progress: progressIndex,
      total: totalSites,
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: Searching upper bar ("Search for people, apps...") for "${email}"...`
    });
    if (email) {
      await pasteEmailInMatchingFrameInput(tabId, email, true, false);
      await sleep(500);

      await updateRunState({
        statusText: `[${progressIndex}/${totalSites}] ${site.name}: Selecting user "${email}"...`
      });
      await chrome.tabs.sendMessage(tabId, {
        type: 'SELECT_USER_FROM_DROPDOWN',
        email
      }).catch(() => {});

      await sleep(750);
      await waitForTabComplete(tabId, 10000);
      await ensureContentScriptReady(tabId);
    }

    await updateRunState({
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: Opening Groups tab...`
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'OPEN_USER_AND_GROUPS_TAB',
      email
    }).catch(() => {});
    await sleep(750);
    await waitForTabComplete(tabId, 8000);
    await ensureContentScriptReady(tabId);

    await updateRunState({
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: Ctrl+F "${kw1}" + Screenshot...`
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'RUN_CTRLF_SEARCH',
      query: kw1,
      showOverlay: true
    }).catch(() => {});
    await sleep(300);
    await captureTabEvidence({
      tabId,
      siteName: site.name,
      siteIndex: site.index,
      stepLabel: `Groups_CtrlF_${kw1}`,
      activeQuery: kw1,
      email,
      hideCtrlFOverlay: false,
      autoDownload
    });

    await updateRunState({
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: Ctrl+F "${kw2}" + Screenshot...`
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'RUN_CTRLF_SEARCH',
      query: kw2,
      showOverlay: true
    }).catch(() => {});
    await sleep(300);
    await captureTabEvidence({
      tabId,
      siteName: site.name,
      siteIndex: site.index,
      stepLabel: `Groups_CtrlF_${kw2}`,
      activeQuery: kw2,
      email,
      hideCtrlFOverlay: false,
      autoDownload
    });
  } else if (site.mode === 'email_column_search' || site.mode === 'email_search') {
    const isEmailCol = site.mode === 'email_column_search' || site.id === 'site_5';
    await updateRunState({
      running: true,
      progress: progressIndex,
      total: totalSites,
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: ${isM365 ? 'Waiting for Active Users & searching' : 'Pasting'} "${email}"...`
    });
    await pasteEmailInMatchingFrameInput(
      tabId,
      email,
      false,
      isEmailCol,
      isM365,
      { progress: progressIndex, total: totalSites, siteName: site.name }
    );
    await sleep(150);

    await captureTabEvidence({
      tabId,
      siteName: site.name,
      siteIndex: site.index,
      stepLabel: isEmailCol ? 'Email_Column_Search' : 'Active_User_Email_Search',
      activeQuery: email,
      email,
      hideCtrlFOverlay: true,
      autoDownload,
      isM365
    });
  } else if (site.mode === 'ctrlf_sheet') {
    const queryToUse = email || kw1;
    await updateRunState({
      running: true,
      progress: progressIndex,
      total: totalSites,
      statusText: `[${progressIndex}/${totalSites}] ${site.name}: Ctrl+F "${queryToUse}"...`
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'RUN_CTRLF_SEARCH',
      query: queryToUse,
      showOverlay: true
    }).catch(() => {});
    await sleep(550);

    await captureTabEvidence({
      tabId,
      siteName: site.name,
      siteIndex: site.index,
      stepLabel: 'Google_Sheet_CtrlF_Email',
      activeQuery: queryToUse,
      email,
      hideCtrlFOverlay: false,
      autoDownload
    });
  }
}

async function startAuditWorkflow(config, targetSiteId = null) {
  await chrome.storage.local.set({ auditConfig: config });

  const sitesToRun = (config.sites || DEFAULT_SITES).filter(s => {
    if (!s.url || !s.url.trim()) return false;
    if (targetSiteId) return s.id === targetSiteId;
    return true;
  });

  if (sitesToRun.length === 0) {
    await updateRunState({
      running: false,
      statusText: 'No valid website URLs provided.'
    });
    return;
  }

  if (!targetSiteId) {
    await chrome.storage.local.set({ auditResults: [] });
  }

  await updateRunState({
    running: true,
    progress: 0,
    total: sitesToRun.length,
    statusText: `Opening ${sitesToRun.length} site(s) in parallel for fast loading...`
  });

  const openedTabs = await Promise.all(
    sitesToRun.map((site, idx) =>
      chrome.tabs.create({ url: site.url, active: idx === 0 })
    )
  );

  for (let i = 0; i < sitesToRun.length; i++) {
    const { auditRunState } = await chrome.storage.local.get('auditRunState');
    if (auditRunState?.cancelRequested) {
      await updateRunState({
        running: false,
        cancelRequested: false,
        statusText: 'Audit stopped by user.'
      });
      return;
    }

    const site = sitesToRun[i];
    const tab = openedTabs[i];
    try {
      await runSingleSiteOnTab(site, tab.id, config, i + 1, sitesToRun.length);
    } catch (err) {
      await appendAuditResult({
        siteIndex: site.index,
        siteName: site.name,
        stepLabel: 'Error',
        activeQuery: config.userEmail || '',
        filename: '',
        screenshotDataUrl: '',
        details: {
          url: site.url,
          title: site.name,
          emailChecked: config.userEmail || '',
          emailFound: false,
          accessVerdict: `Error: ${err?.message || String(err)}`,
          reportingMatchCount: 0,
          tableauMatchCount: 0,
          extractedRows: []
        }
      });
    }
  }

  await updateRunState({
    running: false,
    progress: sitesToRun.length,
    total: sitesToRun.length,
    statusText: `✅ Done! Click "Copy All Captured Screenshots" to paste all images with Ctrl+V!`
  });

  const reportUrl = chrome.runtime.getURL('report/report.html');
  const existingTabs = await chrome.tabs.query({ url: reportUrl });
  if (existingTabs.length > 0) {
    await chrome.tabs.update(existingTabs[0].id, { active: true });
    await chrome.tabs.reload(existingTabs[0].id);
  } else {
    await chrome.tabs.create({ url: reportUrl, active: true });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === 'GET_DEFAULT_CONFIG') {
        sendResponse({ ok: true, defaultConfig: DEFAULT_CONFIG });
        return;
      }

      if (message.type === 'START_FULL_AUDIT') {
        startAuditWorkflow(message.config, message.targetSiteId || null);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'STOP_AUDIT') {
        await updateRunState({ cancelRequested: true, running: false, statusText: 'Stopping audit...' });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'PREPARE_MULTI_PASTE_TABS') {
        const allTabs = await chrome.tabs.query({});
        for (const t of allTabs) {
          if (t.id && t.url && /^https?:\/\//i.test(t.url)) {
            ensureContentScriptReady(t.id).catch(() => {});
          }
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'PASTE_ALL_SCREENSHOTS_SEQUENTIALLY') {
        const tabId = sender?.tab?.id;
        const frameId = sender?.frameId ?? 0;
        if (!tabId) {
          sendResponse({ ok: false, error: 'No target tab' });
          return;
        }

        const { auditResults = [] } = await chrome.storage.local.get('auditResults');
        const shots = auditResults
          .filter(r => r.screenshotDataUrl)
          .map((r, i) => ({
            dataUrl: r.screenshotDataUrl,
            filename: r.filename || `Audit_Screenshot_${i + 1}.png`,
            label: `${r.siteName || 'Site'} (${r.stepLabel || i + 1})`
          }));

        if (shots.length === 0) {
          sendResponse({ ok: false, error: 'No screenshots available' });
          return;
        }

        const markerId = message.markerId || '';

        // Paste each distinct screenshot one-by-one (NO duplicate dropEvt, NO raw DOM appendChild!)
        for (let i = 0; i < shots.length; i++) {
          await chrome.scripting.executeScript({
            target: { tabId, frameIds: [frameId] },
            world: 'MAIN',
            args: [shots[i].dataUrl, shots[i].filename, shots[i].label, i, shots.length, markerId],
            func: async (dataUrl, filename, label, idx, total, mId) => {
              const wait = (ms) => new Promise(r => setTimeout(r, ms));

              function dataUrlToFile(dUrl, fname) {
                const parts = dUrl.split(',');
                const mimeMatch = parts[0].match(/:(.*?);/);
                const mime = mimeMatch ? mimeMatch[1] : 'image/png';
                const binStr = atob(parts[1]);
                const bytes = new Uint8Array(binStr.length);
                for (let j = 0; j < binStr.length; j++) {
                  bytes[j] = binStr.charCodeAt(j);
                }
                return new File([bytes], fname, { type: mime, lastModified: Date.now() + idx });
              }

              function getPmView(el) {
                let cur = el;
                while (cur) {
                  if (cur.pmViewDesc && cur.pmViewDesc.view) return cur.pmViewDesc.view;
                  cur = cur.parentElement;
                }
                const pmRoot = document.querySelector('.ProseMirror[contenteditable="true"], .ProseMirror');
                return pmRoot?.pmViewDesc?.view || null;
              }

              function findTargetEditor(id) {
                if (id) {
                  const direct = document.querySelector(`[data-tua-paste-target="${id}"]`);
                  if (direct) return direct;
                  for (const ifr of document.querySelectorAll('iframe')) {
                    try {
                      const inFrame = ifr.contentDocument?.querySelector(`[data-tua-paste-target="${id}"]`);
                      if (inFrame) return inFrame;
                    } catch (_) {}
                  }
                }
                return (
                  document.activeElement?.closest?.('.ProseMirror[contenteditable="true"], [role="textbox"][contenteditable="true"], [contenteditable="true"], textarea') ||
                  document.querySelector('.ProseMirror[contenteditable="true"], div[role="textbox"][contenteditable="true"]') ||
                  document.activeElement ||
                  document.body
                );
              }

              const editorEl = findTargetEditor(mId);

              let toast = document.getElementById('tua-paste-toast');
              if (!toast) {
                toast = document.createElement('div');
                toast.id = 'tua-paste-toast';
                toast.style.cssText =
                  'position:fixed;top:16px;right:16px;z-index:2147483647;background:#0f172a;color:#f8fafc;' +
                  'padding:10px 16px;border-radius:8px;font:600 13px/1.4 system-ui,sans-serif;' +
                  'box-shadow:0 10px 25px rgba(0,0,0,0.35);border:1px solid #22c55e;pointer-events:none;';
                document.documentElement.appendChild(toast);
              }
              toast.textContent = `📋 Pasting ${idx + 1}/${total}: ${label}...`;

              const viewBefore = getPmView(editorEl);
              if (idx === 0 && viewBefore?.state?.selection?.constructor) {
                window.__tuaPmSelClass = viewBefore.state.selection.constructor;
              }

              function countMediaBlocks(el) {
                if (!el || !el.querySelectorAll) return 0;
                const mediaNodes = el.querySelectorAll(
                  '.mediaSingleView-content-wrap, [data-node-type="mediaSingle"], [data-prosemirror-node-name="mediaSingle"]'
                );
                if (mediaNodes.length > 0) return mediaNodes.length;
                return el.querySelectorAll('[data-testid*="media-card"], img').length;
              }

              function placeCursorInTrailingParagraph(el) {
                const view = getPmView(el);
                if (view && view.state && view.dispatch) {
                  try {
                    let tr = view.state.tr;
                    const paragraphType = view.state.schema?.nodes?.paragraph;
                    const lastChild = tr.doc.lastChild;
                    if (paragraphType && (!lastChild || lastChild.type !== paragraphType || lastChild.content.size > 0)) {
                      tr = tr.insert(tr.doc.content.size, paragraphType.create());
                    }
                    const SelCtor = window.__tuaPmSelClass || view.state.selection?.constructor;
                    if (SelCtor && typeof SelCtor.atEnd === 'function') {
                      tr = tr.setSelection(SelCtor.atEnd(tr.doc));
                    }
                    view.dispatch(tr);
                    view.focus();
                    return;
                  } catch (_) {}
                }

                if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                  const val = el.value || '';
                  if (val.length > 0 && !val.endsWith('\n')) {
                    el.value = val + '\n';
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                  }
                  el.selectionStart = el.selectionEnd = el.value.length;
                  el.focus();
                  return;
                }

                try {
                  el.focus();
                  // Find Jira ProseMirror's trailing <p> element at the bottom of the editor
                  const directParagraphs = Array.from(el.children || []).filter(ch => ch.tagName === 'P');
                  const targetP = directParagraphs.length > 0 ? directParagraphs[directParagraphs.length - 1] : null;
                  const sel = window.getSelection();

                  if (targetP && sel) {
                    targetP.scrollIntoView({ block: 'nearest' });
                    const range = document.createRange();
                    range.setStart(targetP, 0);
                    range.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    document.dispatchEvent(new Event('selectionchange'));
                  } else if (sel) {
                    // Step off any selected mediaSingle node and create a paragraph below
                    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
                    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
                    sel.selectAllChildren(el);
                    sel.collapseToEnd();
                    document.dispatchEvent(new Event('selectionchange'));
                  }
                } catch (_) {}
              }

              // Move cursor into trailing <p> below previous image so previous image is NEVER overwritten!
              if (idx > 0) {
                placeCursorInTrailingParagraph(editorEl);
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                await wait(180);
              }

              if (editorEl?.focus) editorEl.focus();

              const prevMediaCount = countMediaBlocks(editorEl);

              const file = dataUrlToFile(dataUrl, filename);
              const dt = new DataTransfer();
              dt.items.add(file);

              const pasteEvt = new ClipboardEvent('paste', {
                bubbles: true,
                cancelable: true,
                composed: true,
                clipboardData: dt
              });
              editorEl.dispatchEvent(pasteEvt);

              // Wait specifically until THIS screenshot's mediaSingle block is added to the editor
              // (never tricked by background upload progress changes on earlier images!)
              const waitStart = Date.now();
              while (Date.now() - waitStart < 2500) {
                await wait(90);
                if (countMediaBlocks(editorEl) > prevMediaCount) {
                  break;
                }
              }
              // Give Jira's trailing-node & selection handler time to settle before advancing cursor
              await wait(320);

              if (idx === total - 1) {
                if (editorEl?.removeAttribute && mId) {
                  editorEl.removeAttribute('data-tua-paste-target');
                }
                toast.textContent = `✅ Pasted all ${total} separate screenshots!`;
                setTimeout(() => {
                  toast?.remove();
                }, 2200);
              }
            }
          });
        }

        sendResponse({ ok: true, count: shots.length });
        return;
      }

      if (message.type === 'CAPTURE_CURRENT_TAB_EVIDENCE') {
        const tabId = sender?.tab?.id;
        const windowId = sender?.tab?.windowId;
        if (!tabId) {
          sendResponse({ ok: false, error: 'No sender tab' });
          return;
        }
        const screenshotDataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
        const host = new URL(sender.tab.url || 'https://site').hostname;
        const safeStep = (message.stepLabel || 'Manual').replace(/[^a-z0-9]+/gi, '_');
        const filename = `Audit_${host}_${safeStep}_${Date.now()}.png`;

        await appendAuditResult({
          siteIndex: 0,
          siteName: sender.tab.title || host,
          stepLabel: message.stepLabel || 'Manual Capture',
          activeQuery: message.activeQuery || '',
          filename,
          screenshotDataUrl,
          details: message.details || {
            url: sender.tab.url,
            title: sender.tab.title,
            emailChecked: '',
            emailFound: false,
            accessVerdict: 'Manual Evidence Captured',
            reportingMatchCount: 0,
            tableauMatchCount: 0,
            extractedRows: []
          }
        });
        sendResponse({ ok: true });
        return;
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
