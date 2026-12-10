/* AI Device Debug — Dashboard (vanilla JS + Bootstrap 5). Độc lập với các module khác. */
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const csrf = () => decodeURIComponent((document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/) || [])[1] || '');
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { hour12: false }) : '—');
  // "5 phút trước" + giờ đầy đủ khi rê chuột
  const fmtAgo = (ms) => {
    if (!ms) return '—'; const s = Math.max(0, (Date.now() - ms) / 1000);
    const t = s < 60 ? 'vừa xong' : s < 3600 ? `${Math.floor(s / 60)} phút trước` : s < 86400 ? `${Math.floor(s / 3600)} giờ trước` : s < 604800 ? `${Math.floor(s / 86400)} ngày trước` : fmt(ms);
    return `<span title="${fmt(ms)}">${t}</span>`;
  };
  const ls = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* */ } } };
  const ST_CLS = { RECEIVED: 'secondary', ANALYZING: 'info', SSH_CONNECTING: 'info', INSPECTING: 'primary', FIX_REQUIRED: 'warning', FIXING: 'warning', VERIFYING: 'primary', SUCCESS: 'success', FAILED: 'danger' };
  const STATUSES = Object.keys(ST_CLS);
  const TYPES = ['ERROR', 'TEXT', 'LOG', 'STACK', 'SCREENSHOT', 'IMAGE', 'DEVICE_INFO', 'APP_INFO', 'NETWORK_ERROR', 'XTOUCH_RESULT'];
  // Trạng thái lỗi — hiển thị tiếng Việt (giá trị gửi API giữ nguyên NEW/READ/RESOLVED/IGNORED).
  const EV_ST = { NEW: ['Chờ Xử Lý', 'warn'], READ: ['Đã Lấy (API)', 'info'], RESOLVED: ['Đã Xử Lý', 'ok'], IGNORED: ['Bỏ Qua', 'mute'] };
  const evStLabel = (s) => (EV_ST[s] ? EV_ST[s][0] : s);
  const evStSelect = (e) => `<select class="dd-st dd-st-${(EV_ST[e.status] || [0, 'mute'])[1]}" data-st="${esc(e.eventId)}" title="Đổi trạng thái">${Object.keys(EV_ST).map((k) => `<option value="${k}"${k === e.status ? ' selected' : ''}>${EV_ST[k][0]}</option>`).join('')}</select>`;
  const evStBadge = (s) => `<span class="dd-st dd-st-${(EV_ST[s] || [0, 'mute'])[1]} is-badge">${esc(evStLabel(s))}</span>`;
  const imgUrl = (id) =>`/api/device-debug/image/${encodeURIComponent(id)}`;

  async function api(p, o) {
    o = o || {};
    const init = { method: o.method || 'GET', credentials: 'same-origin', headers: {} };
    if (o.body !== undefined) { init.method = o.method || 'POST'; init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(o.body); }
    if (init.method !== 'GET') init.headers['x-csrf-token'] = csrf();
    const r = await fetch(p.startsWith('/api/') ? p : '/api/device-debug' + p, init);
    if (r.status === 401) { location.href = '/'; throw new Error('Hết phiên đăng nhập'); }
    const j = await r.json().catch(() => ({ ok: false, error: 'Phản hồi không hợp lệ' }));
    if (!j.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  }
  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = `toast align-items-center text-bg-${type || 'success'} border-0`;
    el.innerHTML = `<div class="d-flex"><div class="toast-body">${esc(msg)}</div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
    $('#toasts').appendChild(el); const t = new bootstrap.Toast(el, { delay: type === 'danger' ? 7000 : 3500 }); t.show();
    el.addEventListener('hidden.bs.toast', () => el.remove());
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, 'danger'); } };

  /* ---------- Hộp xác nhận / nhập liệu riêng (KHÔNG dùng confirm/prompt/alert của trình duyệt) ----------
   * Cùng kiểu .cfm-* của Dashboard (admin.css). z-index 1400 > mọi modal Bootstrap.
   * askConfirm({title, subject, message, confirmText, danger}) -> Promise<boolean>
   * askInput({title, message, value, multiline, confirmText}) -> Promise<string|null>
   * showCopyBox(text) -> hộp chứa sẵn nội dung đã bôi đen để Ctrl+C khi trình duyệt chặn copy. */
  function dlgShell(inner, o) {
    return new Promise((resolve) => {
      const ov = document.createElement('div'); ov.className = 'cfm-ov';
      ov.innerHTML = `<div class="cfm-box" role="dialog" aria-modal="true">${inner}</div>`; document.body.appendChild(ov);
      const done = (v) => { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(o.esc); }
        else if (e.key === 'Enter' && o.enter && !(e.target && e.target.tagName === 'TEXTAREA' && !(e.ctrlKey || e.metaKey))) { e.preventDefault(); e.stopPropagation(); o.enter(done, ov); }
      };
      ov.querySelector('.cfm-no').addEventListener('click', () => done(o.esc));
      ov.addEventListener('mousedown', (e) => { if (e.target === ov) done(o.esc); });
      document.addEventListener('keydown', onKey, true); // capture: thắng focus-trap của modal Bootstrap
      if (o.wire) o.wire(ov, done);
      setTimeout(() => { const el = ov.querySelector(o.focus); if (el) { el.focus(); if (o.select && el.select) el.select(); } }, 30);
    });
  }
  function askConfirm(o = {}) {
    const danger = o.danger !== false;
    return dlgShell(`<div class="cfm-ic ${danger ? 'danger' : 'info'}"><i class="bi ${o.icon || (danger ? 'bi-exclamation-triangle' : 'bi-question-circle')}"></i></div>
      <div class="cfm-title">${esc(o.title || 'Xác nhận')}</div>${o.subject ? `<div class="cfm-subject">${esc(o.subject)}</div>` : ''}${o.message ? `<div class="cfm-msg">${esc(o.message)}</div>` : ''}
      <div class="cfm-acts"><button class="btn btn-sm btn-outline-secondary cfm-no">${esc(o.cancelText || 'Huỷ')}</button><button class="btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'} cfm-yes">${o.confirmIcon ? `<i class="bi ${o.confirmIcon}"></i> ` : ''}${esc(o.confirmText || 'Đồng ý')}</button></div>`,
    { esc: false, focus: '.cfm-yes', enter: (done) => done(true), wire: (ov, done) => ov.querySelector('.cfm-yes').addEventListener('click', () => done(true)) });
  }
  function askInput(o = {}) {
    const field = o.multiline ? `<textarea class="form-control cfm-input" rows="4">${esc(o.value || '')}</textarea>` : `<input type="text" class="form-control form-control-sm cfm-input" value="${esc(o.value || '')}">`;
    const submit = (done, ov) => { const v = ov.querySelector('.cfm-input').value.trim(); done(v || (o.allowEmpty ? '' : null)); };
    return dlgShell(`<div class="cfm-ic info"><i class="bi ${o.icon || 'bi-pencil-square'}"></i></div><div class="cfm-title">${esc(o.title || 'Nhập thông tin')}</div>${o.message ? `<div class="cfm-msg">${esc(o.message)}</div>` : ''}${field}
      ${o.multiline ? '<div class="small text-secondary mt-1">Ctrl+Enter để xác nhận</div>' : ''}
      <div class="cfm-acts"><button class="btn btn-sm btn-outline-secondary cfm-no">${esc(o.cancelText || 'Huỷ')}</button><button class="btn btn-sm btn-primary cfm-yes">${o.confirmIcon ? `<i class="bi ${o.confirmIcon}"></i> ` : ''}${esc(o.confirmText || 'Lưu')}</button></div>`,
    { esc: null, focus: '.cfm-input', select: !o.multiline, enter: submit, wire: (ov, done) => ov.querySelector('.cfm-yes').addEventListener('click', () => submit(done, ov)) });
  }
  function showCopyBox(text) {
    return dlgShell(`<div class="cfm-ic info"><i class="bi bi-clipboard"></i></div><div class="cfm-title">Copy thủ công</div><div class="cfm-msg">Trình duyệt chặn copy tự động — nội dung đã được bôi đen, bấm Ctrl+C.</div>
      <textarea class="form-control mono cfm-input" rows="4" readonly>${esc(text)}</textarea><div class="cfm-acts"><button class="btn btn-sm btn-primary cfm-no">Đóng</button></div>`,
    { esc: null, focus: '.cfm-input', select: true });
  }

  /* ---------- khung Dashboard ---------- */
  function applyTheme(t) { document.documentElement.setAttribute('data-bs-theme', t); $('#themeToggle').textContent = t === 'light' ? '☀️' : '🌙'; ls.set('admin_theme', t); }
  applyTheme(ls.get('admin_theme', 'light'));
  $('#themeToggle').onclick = () => applyTheme(document.documentElement.getAttribute('data-bs-theme') === 'light' ? 'dark' : 'light');
  (function () { const b = $('#sideToggle'); const ap = (on) => document.body.classList.toggle('side-collapsed', on); ap(ls.get('admin_side_collapsed', '0') === '1'); b.onclick = () => { const on = !document.body.classList.contains('side-collapsed'); ap(on); ls.set('admin_side_collapsed', on ? '1' : '0'); }; })();
  $('#menuToggle').onclick = () => { const s = $('.sidebar'); if (s) s.classList.toggle('open'); };
  const brand = $('#brandHome'); if (brand) brand.onclick = () => { location.href = '/admin'; };
  const lo = $('#logoutBtn'); if (lo) lo.onclick = async () => { try { await api('/api/auth/logout', { body: {} }); } catch (e) { /* */ } location.href = '/'; };
  const MENU_ROLES = { dashboard: ['admin', 'manager', 'viewer', 'developer'], devices: ['admin', 'manager'], customers: ['admin', 'manager'], live: ['admin', 'manager', 'viewer'], controlall: ['admin', 'manager'], viewer: ['admin', 'manager', 'viewer'], logs: ['admin', 'manager', 'viewer'], api: ['admin', 'developer'], settings: ['admin'], regsetting: ['admin'], luafiles: ['admin'], account: ['admin', 'manager', 'viewer', 'developer'] };
  api('/api/auth/me').then((j) => { const a = j.user || {}; $('#whoami').textContent = a.username || '—'; if (!a.role) return; $$('#menu .nav-link[data-page]').forEach((el) => { const r = MENU_ROLES[el.dataset.page]; el.classList.toggle('d-none', !!r && !r.includes(a.role)); }); }).catch(() => {});

  /* ---------- tabs ---------- */
  let tab = ls.get('dd_tab', 'devices');
  function showTab(t) { tab = t; $$('.dd-tabs .nav-link').forEach((b) => b.classList.toggle('active', b.dataset.tab === t)); $$('.dd-pane').forEach((p) => p.classList.toggle('d-none', p.id !== 'tab-' + t)); ls.set('dd_tab', t); refresh(); }
  $$('.dd-tabs .nav-link').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });

  /* ================= THIẾT BỊ ================= */
  let devices = [];
  async function loadDevices() {
    devices = (await api('/devices')).devices;
    const opts = devices.map((d) => `<option value="${d.id}">#${d.id} ${esc(d.name)} (${esc(d.host)})</option>`).join('');
    // Mặc định chọn device có dữ liệu debug MỚI NHẤT (thay vì device đầu danh sách).
    const latest = devices.filter((d) => d.lastEventAt).sort((a, b) => b.lastEventAt - a.lastEventAt)[0];
    for (const id of ['#evDev', '#imDev', '#agDev']) {
      const s = $(id); const cur = s.value;
      s.innerHTML = (id === '#evDev' ? '<option value="">Mọi device</option>' : '') + opts;
      if (cur) s.value = cur; else if (id !== '#evDev' && latest) s.value = String(latest.id);
    }
    const n = devices.reduce((a, d) => a + d.newEvents, 0); const b = $('#newBadge'); b.textContent = n; b.classList.toggle('d-none', !n);
    renderDevices(); renderKpis();
  }
  function renderDevices() {
    const q = $('#dvQ').value.trim().toLowerCase(); const f = $('#dvF').value;
    const rows = devices.filter((d) => (!q || `${d.name} ${d.host}`.toLowerCase().includes(q))
      && (f !== 'events' || d.lastEventAt) && (f !== 'allowed' || d.debug.debugAllowed) && (f !== 'online' || d.status === 'online'))
      .sort((a, b) => (b.lastEventAt || 0) - (a.lastEventAt || 0) || a.id - b.id);
    $('#dvBody').innerHTML = rows.map((d) => {
      const s = d.debug;
      const ssh = !s.sshConfigured ? '<span class="text-secondary small">Chưa cấu hình</span>' : (s.lastSshOk == null ? '<span class="small">Chưa kiểm tra</span>' : `<span class="badge ${s.lastSshOk ? 'badge-on' : 'badge-off'}" title="${esc(s.lastSshMsg)}">${s.lastSshOk ? 'OK' : 'Lỗi'}</span>`);
      const on = d.status === 'online';
      return `<tr>
        <td class="text-secondary small">#${d.id}</td>
        <td><div class="dd-dev"><b>${esc(d.name)}</b>${d.newEvents ? ` <span class="badge rounded-pill text-bg-danger" title="Lỗi chờ xử lý">${d.newEvents}</span>` : ''}${d.name !== d.host ? `<span class="mono">${esc(d.host)}</span>` : ''}</div></td>
        <td><span class="dd-dot ${on ? 'on' : 'off'}"></span><span class="small">${on ? 'Online' : 'Offline'}</span></td>
        <td class="small text-nowrap">${fmtAgo(d.lastSeen)}</td>
        <td class="small dd-msg">${d.lastError ? `<div class="dd-clamp" title="${esc(d.lastError.message)}"><span class="dd-cat">${esc(d.lastError.category)}</span> ${esc(d.lastError.message)}</div><span class="text-secondary">${fmtAgo(d.lastError.at)}</span>` : '<span class="text-secondary">—</span>'}</td>
        <td class="text-nowrap">${ssh}</td>
        <td>${s.debugAllowed ? '<span class="badge badge-on">Cho phép</span>' : '<span class="badge badge-off">Tắt</span>'}${d.session ? `<br><span class="badge text-bg-${ST_CLS[d.session.status]}">${d.session.status}</span>` : ''}</td>
        <td class="text-end text-nowrap">
          <button class="btn btn-sm btn-outline-info icon" data-shot="${d.id}" title="Chụp màn hình ngay"><i class="bi bi-camera"></i></button>
          <button class="btn btn-sm btn-outline-secondary icon" data-ev="${d.id}" title="Xem lỗi"><i class="bi bi-bug"></i></button>
          <button class="btn btn-sm btn-outline-success icon" data-ssh="${d.id}" title="Kiểm tra SSH"><i class="bi bi-terminal"></i></button>
          <button class="btn btn-sm btn-outline-primary icon" data-cfg="${d.id}" title="Cấu hình Debug/SSH"><i class="bi bi-sliders"></i></button>
        </td></tr>`;
    }).join('') || '<tr><td colspan="8"><div class="state-box"><i class="bi bi-inbox"></i><div class="state-title">Không có device</div></div></td></tr>';
  }
  /* ---------- số liệu tổng quan (KPI) ---------- */
  function renderKpis() {
    const on = devices.filter((d) => d.status === 'online').length;
    $('#kpOn').textContent = devices.length ? on : '–'; $('#kpTot').textContent = devices.length ? `/ ${devices.length}` : '';
    $('#kpNew').textContent = devices.length ? devices.reduce((a, d) => a + (d.newEvents || 0), 0) : '–';
  }
  async function loadKpiExtra() {
    try { const ss = (await api('/sessions')).sessions; $('#kpSes').textContent = ss.filter((s) => !['SUCCESS', 'FAILED'].includes(s.status)).length; } catch (_) {}
    try { const r = await api('/banned-ips?limit=1'); $('#kpBip').textContent = r.total; const b = $('#bipBadge'); b.textContent = r.total; b.classList.toggle('d-none', !r.total); } catch (_) {}
  }
  $$('#ddKpis [data-go]').forEach((b) => { b.onclick = () => showTab(b.dataset.go); });
  $('#dvQ').oninput = renderDevices; $('#dvF').onchange = renderDevices; $('#dvReload').onclick = guard(loadDevices);
  $('#dvBody').addEventListener('click', guard(async (e) => {
    const s = e.target.closest('[data-shot]'); if (s) { s.disabled = true; try { const r = await api(`/device/${s.dataset.shot}/screenshot-request`, { body: {} }); toast('Đã chụp màn hình'); openImages([{ imageId: r.imageId, createdAt: Date.now(), source: 'server' }], 'Screenshot mới'); } finally { s.disabled = false; } return loadDevices(); }
    const v = e.target.closest('[data-ev]'); if (v) { $('#evDev').value = v.dataset.ev; return showTab('events'); }
    const h = e.target.closest('[data-ssh]'); if (h) { h.disabled = true; try { const r = await api(`/device/${h.dataset.ssh}/ssh-check`, { body: {} }); toast(r.message, r.ok ? 'success' : 'warning'); } finally { h.disabled = false; } return loadDevices(); }
    const c = e.target.closest('[data-cfg]'); if (c) openCfg(Number(c.dataset.cfg));
  }));

  const mCfg = new bootstrap.Modal($('#mCfg')); let cfgId = null;
  function openCfg(id) {
    const d = devices.find((x) => x.id === id); cfgId = id;
    $('#cfgTitle').textContent = `Cấu hình Debug — ${d.name} (${d.host})`;
    $('#cfAllow').checked = d.debug.debugAllowed; $('#cfUser').value = ''; $('#cfPort').value = d.debug.sshPort || 22; $('#cfKey').value = '';
    $('#cfState').textContent = d.debug.sshConfigured ? 'SSH đã cấu hình (user/key không hiển thị). Để trống = giữ nguyên.' : 'Chưa cấu hình SSH.';
    mCfg.show();
  }
  $('#cfSave').onclick = guard(async () => {
    const b = { debugAllowed: $('#cfAllow').checked, sshPort: Number($('#cfPort').value) || 22 };
    if ($('#cfUser').value.trim()) b.sshUser = $('#cfUser').value.trim();
    if ($('#cfKey').value.trim()) b.sshKeyPath = $('#cfKey').value.trim();
    await api(`/device/${cfgId}/config`, { body: b }); mCfg.hide(); toast('Đã lưu'); loadDevices();
  });

  /* ================= ERROR LOG ================= */
  $('#evType').innerHTML = '<option value="">Mọi loại</option>' + TYPES.map((t) => `<option>${t}</option>`).join('');
  async function loadEvents() {
    const qs = new URLSearchParams({ deviceId: $('#evDev').value, type: $('#evType').value, category: $('#evCat').value, status: $('#evSt').value, q: $('#evQ').value.trim(), limit: 300 });
    const ev = (await api('/events?' + qs)).events;
    $('#evCount').textContent = ev.length >= 300 ? '300+ lỗi (hiện 300 mới nhất)' : `${ev.length} lỗi`;
    $('#evBody').innerHTML = ev.map((e) => `<tr class="dd-ev-row${e.status === 'NEW' ? ' is-new' : ''}" data-open-row="${esc(e.eventId)}">
      <td class="small text-nowrap">${fmtAgo(e.createdAt)}</td>
      <td class="small text-nowrap"><span class="text-secondary">#${e.deviceId}</span> <b>${esc(e.deviceName || '')}</b>${e.deviceIp && e.deviceIp !== e.deviceName ? `<div class="mono text-secondary">${esc(e.deviceIp)}</div>` : ''}${e.ipVerified ? '' : ' <i class="bi bi-exclamation-triangle text-warning" title="IP chưa xác minh khớp Registry"></i>'}</td>
      <td><span class="dd-type dd-type-${typeCls(e.eventType)}">${esc(e.eventType)}</span></td>
      <td><span class="dd-cat">${esc(e.category)}</span></td>
      <td class="small dd-app" title="${esc(e.application || '')}">${esc(e.application || '')}</td>
      <td class="small dd-msg"><div class="dd-clamp" title="${esc(String(e.message || '').slice(0, 600))}">${esc(String(e.message || '').slice(0, 300))}</div></td>
      <td class="small text-nowrap text-secondary">${e.images ? `<i class="bi bi-image"></i> ${e.images}` : ''}</td>
      <td>${evStSelect(e)}</td>
      <td class="text-end"><button class="btn btn-sm btn-outline-info" data-open="${esc(e.eventId)}"><i class="bi bi-eye"></i> Xem</button></td></tr>`).join('') || '<tr><td colspan="9"><div class="state-box"><i class="bi bi-inbox"></i><div class="state-title">Chưa có lỗi nào</div></div></td></tr>';
  }
  const typeCls = (t) => (['ERROR', 'NETWORK_ERROR', 'STACK'].includes(t) ? 'err' : ['SCREENSHOT', 'IMAGE'].includes(t) ? 'img' : 'info');
  let evTimer = null;
  $('#evQ').oninput = () => { clearTimeout(evTimer); evTimer = setTimeout(guard(loadEvents), 300); };
  ['#evDev', '#evType', '#evCat', '#evSt'].forEach((s) => { $(s).onchange = guard(loadEvents); });
  $('#evReload').onclick = guard(loadEvents);
  // Bấm "Xem" hoặc bấm vào dòng (trừ ô đổi trạng thái) để mở chi tiết.
  $('#evBody').addEventListener('click', guard(async (e) => {
    if (e.target.closest('select, a, input')) return;
    const o = e.target.closest('[data-open]') || e.target.closest('[data-open-row]'); if (o) await openEvent(o.dataset.open || o.dataset.openRow);
  }));
  // Đổi trạng thái ngay trên bảng (pill dropdown).
  $('#evBody').addEventListener('change', guard(async (e) => {
    const s = e.target.closest('[data-st]'); if (!s) return;
    const v = s.value; s.disabled = true;
    try {
      await api(`/events/${encodeURIComponent(s.dataset.st)}/status`, { body: { status: v } });
      s.className = `dd-st dd-st-${EV_ST[v][1]}`; toast(`Đã chuyển: ${evStLabel(v)}`);
      loadDevices().catch(() => {});
    } catch (err) { loadEvents().catch(() => {}); throw err; } finally { s.disabled = false; s.blur(); }
  }));

  const mEv = new bootstrap.Modal($('#mEv')); let curEv = null;
  async function openEvent(id) {
    const e = (await api('/events/' + encodeURIComponent(id))).event; curEv = e;
    $('#evTitle').textContent = `${e.eventType} · #${e.deviceId} ${e.deviceName || ''} · ${fmt(e.createdAt)}`;
    $('#evBodyM').innerHTML = `
      <div class="dd-meta mb-3">
        <div><small>IP</small><span class="mono">${esc(e.deviceIp || '—')}</span> ${e.ipVerified ? '<span class="badge badge-on">khớp Registry</span>' : '<span class="badge text-bg-warning">chưa xác minh</span>'}</div>
        <div><small>Nhóm</small><span class="dd-cat">${esc(e.category)}</span></div>
        <div><small>App</small><span class="text-break">${esc(e.application || '—')}</span></div>
        <div><small>Nguồn</small><span class="text-uppercase">${esc(e.source)}</span></div>
        <div><small>Trạng thái</small>${evStBadge(e.status)}</div>
        ${e.session ? `<div><small>Phiên debug</small><span class="badge text-bg-${ST_CLS[e.session.status]}">${e.session.status}</span></div>` : ''}
      </div>
      <h6>Error Message</h6><div class="dd-pre">${esc(e.message || '')}</div>
      ${e.stack ? `<h6 class="mt-3">Stack Trace</h6><div class="dd-pre">${esc(e.stack)}</div>` : ''}
      ${e.log ? `<h6 class="mt-3">Log</h6><div class="dd-pre">${esc(e.log)}</div>` : ''}
      ${e.images.length ? `<h6 class="mt-3">Screenshot</h6><div class="dd-imgs">${e.images.map((im) => `<img src="${imgUrl(im.imageId)}" data-img="${im.imageId}" title="${im.width}x${im.height}">`).join('')}</div>` : ''}
      ${e.info ? `<h6 class="mt-3">Thông tin thiết bị / ứng dụng</h6><div class="dd-pre">${esc(JSON.stringify(e.info, null, 2))}</div>` : ''}
      <h6 class="mt-3">Lịch sử</h6>${e.timeline.map((t) => `<div class="dd-tl ${t.level}">${fmt(t.ts)} [${esc(t.event)}] ${esc(t.actor || '')} ${esc(t.message || '')}</div>`).join('')}`;
    $$('#evBodyM [data-img]').forEach((im) => { im.onclick = () => openImages(e.images, 'Ảnh của event'); });
    mEv.show();
  }
  const setEv = (st) => guard(async () => { await api(`/events/${encodeURIComponent(curEv.eventId)}/status`, { body: { status: st } }); mEv.hide(); toast('Đã chuyển: ' + evStLabel(st)); loadEvents().catch(() => {}); loadDevices().catch(() => {}); });
  $('#evResolve').onclick = setEv('RESOLVED'); $('#evIgnore').onclick = setEv('IGNORED');
  $('#evDelOne').onclick = guard(async () => {
    if (!(await askConfirm({ title: 'Xoá lỗi này?', subject: `${curEv.eventType} · #${curEv.deviceId} ${curEv.deviceName || ''}`, message: 'Xoá vĩnh viễn lỗi và ảnh kèm theo. Không khôi phục được.', confirmText: 'Xoá', confirmIcon: 'bi-trash3' }))) return;
    const r = await api('/events/delete', { body: { eventIds: [curEv.eventId] } });
    mEv.hide(); toast(`Đã xoá ${r.deletedEvents} lỗi, ${r.deletedImages} ảnh`); loadEvents(); loadDevices().catch(() => {});
  });
  $('#evDelAll').onclick = guard(async () => {
    const dev = $('#evDev').value;
    const d = dev && devices.find((x) => String(x.id) === dev);
    const label = d ? `TOÀN BỘ lỗi của máy #${d.id} ${d.name}` : 'TẤT CẢ lỗi của MỌI máy';
    if (!(await askConfirm({ title: 'Xoá lỗi hàng loạt?', subject: label, message: 'Xoá vĩnh viễn kèm toàn bộ ảnh. Không khôi phục được.', confirmText: 'Xoá', confirmIcon: 'bi-trash3' }))) return;
    if (!d && !(await askConfirm({ title: 'Xác nhận lần 2', subject: 'Xoá TẤT CẢ lỗi của MỌI máy', message: 'Bạn chắc chắn? Thao tác này không thể hoàn tác.', confirmText: 'Xoá tất cả', confirmIcon: 'bi-trash3' }))) return;
    const r = await api('/events/delete', { body: d ? { deviceId: d.id } : { all: true } });
    toast(`Đã xoá ${r.deletedEvents} lỗi, ${r.deletedImages} ảnh`); loadEvents(); loadDevices().catch(() => {});
  });
  $('#evSession').onclick = guard(async () => {
    const req = await askInput({ title: 'Tạo phiên Debug', message: 'Yêu cầu cho phiên debug (Claude sẽ đọc):', value: curEv.message || '', multiline: true, confirmText: 'Tạo phiên', confirmIcon: 'bi-terminal', icon: 'bi-terminal', allowEmpty: true });
    if (req == null) return;
    const s = (await api('/session/create', { body: { deviceId: curEv.deviceId, eventIds: [curEv.eventId], request: req } })).session;
    mEv.hide(); toast('Đã tạo phiên ' + s.sessionId.slice(0, 8)); curSes = s.sessionId; showTab('sessions');
  });

  /* ================= ẢNH ================= */
  const picked = new Set(); let images = [];
  const IM_PAGE = 60;
  const thumbHtml = (im) => `<div class="dd-thumb${picked.has(im.imageId) ? ' picked' : ''}" data-id="${im.imageId}"><input type="checkbox" class="form-check-input pick" data-pick="${im.imageId}"${picked.has(im.imageId) ? ' checked' : ''} title="Chọn để so sánh"><button class="dd-thumb-insp" data-insp="${im.imageId}" title="Soi màu &amp; chữ (toạ độ, màu, OCR)"><i class="bi bi-eyedropper"></i></button>${im.mime === 'image/png' ? '<span class="dd-thumb-png" title="PNG — màu chuẩn 100%">PNG</span>' : ''}<img loading="lazy" src="${imgUrl(im.imageId)}" alt=""><div class="cap"><div class="d-flex justify-content-between gap-1"><span>${fmtAgo(im.createdAt)}</span><span class="text-uppercase">${esc(im.source)}</span></div><div class="d-flex justify-content-between gap-1"><span>${im.width}×${im.height} · ${Math.round(im.bytes / 1024)}KB</span><a href="${imgUrl(im.imageId)}?download=1" title="Tải ảnh gốc"><i class="bi bi-download"></i></a></div></div></div>`;
  async function loadImages(more) {
    if (!$('#imDev').value) { if (!devices.length) await loadDevices(); }
    const id = $('#imDev').value || (devices[0] && devices[0].id); if (!id) return;
    const page = (await api(`/images?deviceId=${id}&limit=${IM_PAGE + 1}&offset=${more ? images.length : 0}`)).images;
    const hasMore = page.length > IM_PAGE; page.length = Math.min(page.length, IM_PAGE);
    if (more) images = images.concat(page); else { images = page; picked.clear(); $('#imCompare').disabled = true; }
    $('#imGrid').innerHTML = images.map(thumbHtml).join('')
      || '<div class="state-box"><i class="bi bi-image"></i><div class="state-title">Chưa có ảnh — bấm "Chụp ngay"</div></div>';
    $('#imMore').hidden = !hasMore; $('#imCount').textContent = images.length ? `${images.length}${hasMore ? '+' : ''} ảnh` : '';
  }
  $('#imDev').onchange = guard(() => loadImages());
  $('#imMore').onclick = guard(async () => { const b = $('#imMore'); b.disabled = true; try { await loadImages(true); } finally { b.disabled = false; } });
  $('#imShot').onclick = guard(async () => {
    const dev = $('#imDev').value; if (!dev) throw new Error('Chưa chọn thiết bị');
    const b = $('#imShot'); b.disabled = true; try { await api(`/device/${dev}/screenshot-request`, { body: {} }); toast('Đã chụp (PNG)'); } finally { b.disabled = false; } await loadImages();
  });
  $('#imGrid').addEventListener('click', (e) => {
    const p = e.target.closest('[data-pick]');
    if (p) { if (p.checked) picked.add(p.dataset.pick); else picked.delete(p.dataset.pick); p.closest('.dd-thumb').classList.toggle('picked', p.checked); $('#imCompare').disabled = picked.size !== 2; return; }
    if (e.target.tagName === 'A') return;
    const ins = e.target.closest('[data-insp]'); if (ins) { openInspector(ins.dataset.insp); return; }
    const t = e.target.closest('.dd-thumb'); if (t) { const im = images.find((x) => x.imageId === t.dataset.id); openImages([im], 'Ảnh'); }
  });
  $('#imCompare').onclick = () => { const sel = images.filter((x) => picked.has(x.imageId)).sort((a, b) => a.createdAt - b.createdAt); openImages(sel, 'So sánh: TRƯỚC ↔ SAU'); };

  const mImg = new bootstrap.Modal($('#mImg'));
  function openImages(list, title) {
    $('#imgTitle').textContent = title; $('#imgBody').classList.remove('zoom');
    $('#imgBody').innerHTML = list.map((im, i) => `<figure><img src="${imgUrl(im.imageId)}"><figcaption class="small mt-1">${list.length === 2 ? (i ? 'SAU' : 'TRƯỚC') + ' · ' : ''}${fmt(im.createdAt)}
      <button class="btn btn-sm btn-info ms-2" data-insp="${esc(im.imageId)}"><i class="bi bi-eyedropper"></i> Soi màu &amp; chữ</button></figcaption></figure>`).join('');
    mImg.show();
  }
  $('#imgBody').addEventListener('click', (e) => { const b = e.target.closest('[data-insp]'); if (b) { mImg.hide(); openInspector(b.dataset.insp); } });
  $('#imgZoom').onclick = () => $('#imgBody').classList.toggle('zoom');

  /* ================= SOI MÀU & CHỮ =================
   * Ảnh vẽ lên canvas ở kích thước GỐC -> toạ độ = pixel ảnh = toạ độ màn hình phone (screenshot gốc).
   * Bấm: lấy điểm màu · Ctrl + kéo (hoặc bật nút "Khoanh vùng"): khoanh vùng x1,y1,x2,y2 · Ctrl + lăn: thu phóng.
   * OCR gọi server (đa ngôn ngữ, đọc cả ảnh hoặc theo vùng). */
  const mInsp = new bootstrap.Modal($('#mInsp'));
  const cv = $('#inCv'); const ov = $('#inOv'); const ctx = cv.getContext('2d', { willReadFrequently: true }); const octx = ov.getContext('2d');
  const loupe = $('#inLoupe'); const lctx = loupe.querySelector('canvas').getContext('2d');
  const I = { id: null, W: 0, H: 0, data: null, zoom: 1, pts: [], reg: null, drag: null, regMode: false, ocr: null, hoverLine: -1, cur: null };
  const hex6 = (n) => n.toString(16).toUpperCase().padStart(6, '0');
  const pix = (x, y) => { if (!I.data || x < 0 || y < 0 || x >= I.W || y >= I.H) return null; const i = (y * I.W + x) * 4; const d = I.data.data; return (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]; };
  // Copy chắc chắn: textarea đặt TRONG modal đang mở (Bootstrap giữ focus trong modal -> đặt ngoài body thì select() mất, copy rỗng),
  // copy đồng bộ ngay trong cú bấm, kiểm tra kết quả thật; chỉ báo "Đã copy" khi thành công.
  function copyFallback(t) {
    const host = document.querySelector('.modal.show .modal-content') || document.body;
    const prev = document.activeElement;
    const ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;padding:0;border:0;opacity:0;z-index:-1';
    host.appendChild(ta); ta.focus({ preventScroll: true }); ta.select(); ta.setSelectionRange(0, t.length);
    let ok = false; try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove(); if (prev && prev.focus) try { prev.focus({ preventScroll: true }); } catch (_) {}
    return ok;
  }
  async function copyText(t, what) {
    t = String(t == null ? '' : t);
    let ok = copyFallback(t);
    if (!ok && navigator.clipboard && window.isSecureContext) { try { await navigator.clipboard.writeText(t); ok = true; } catch (_) { ok = false; } }
    if (ok) toast('Đã copy ' + (what || '') + ': ' + (t.length > 60 ? t.slice(0, 60) + '…' : t));
    else { toast('Trình duyệt chặn copy — hãy bôi đen và Ctrl+C thủ công', 'danger'); showCopyBox(t); }
  }
  const lsIn = { lang: ls.get('dd_ocr_lang', 'vi'), sim: ls.get('dd_insp_sim', '90'), fmt: ls.get('dd_insp_fmt', 'find') };
  $('#inLang').value = lsIn.lang; $('#inSim').value = lsIn.sim; $('#inFmt').value = lsIn.fmt;

  // keep = { pts, reg }: giữ điểm/vùng khi đổi sang ảnh PNG mới -> đọc lại màu tại đúng toạ độ cũ.
  async function openInspector(id, keep) {
    Object.assign(I, { id, W: 0, H: 0, data: null, pts: [], reg: null, drag: null, ocr: null, hoverLine: -1, cur: null, mime: '', dev: '' });
    $('#inSize').textContent = 'đang tải…'; $('#inLines').innerHTML = ''; $('#inLnCnt').textContent = '–';
    $('#inOcrMeta').textContent = 'Chưa đọc. Bấm "Đọc cả ảnh", hoặc khoanh vùng rồi bấm "Đọc chữ".';
    $('#inCopyText').disabled = true; $('#inOcrRe').disabled = true;
    $('#inFmtBadge').hidden = true; $('#inPngShot').hidden = true;
    setITab('color'); renderPts(); renderReg(); setCur(null);
    if (!keep) mInsp.show();
    let url;
    try {
      const res = await fetch(imgUrl(id), { credentials: 'same-origin' }); if (!res.ok) throw new Error('HTTP ' + res.status);
      I.mime = (res.headers.get('Content-Type') || '').split(';')[0]; I.dev = res.headers.get('X-DD-Device') || '';
      url = URL.createObjectURL(await res.blob());
    } catch (_) { $('#inSize').textContent = 'không tải được ảnh'; toast('Không tải được ảnh (có thể đã bị xoá theo hạn lưu trữ)', 'danger'); return; }
    if (I.id !== id) { URL.revokeObjectURL(url); return; }
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url); if (I.id !== id) return;
      I.W = img.naturalWidth; I.H = img.naturalHeight; cv.width = ov.width = I.W; cv.height = ov.height = I.H;
      ctx.drawImage(img, 0, 0); I.data = ctx.getImageData(0, 0, I.W, I.H, { colorSpace: 'srgb' });
      $('#inSize').textContent = `${I.W} × ${I.H}`;
      renderFmt();
      if (keep) {
        I.pts = (keep.pts || []).filter((p) => p.x < I.W && p.y < I.H).map((p) => ({ x: p.x, y: p.y, c: pix(p.x, p.y) }));
        I.reg = keep.reg && keep.reg[2] < I.W && keep.reg[3] < I.H ? keep.reg : null; renderPts(); renderReg();
      }
      fitZoom(); drawOv();
    };
    img.onerror = () => { URL.revokeObjectURL(url); $('#inSize').textContent = 'không tải được ảnh'; };
    img.src = url;
  }
  const isLossless = () => I.mime === 'image/png';
  function renderFmt() {
    const b = $('#inFmtBadge'); b.hidden = false;
    b.className = 'dd-fmt-badge ' + (isLossless() ? 'ok' : 'warn');
    b.innerHTML = isLossless() ? '<i class="bi bi-patch-check-fill"></i> PNG · màu chuẩn 100%' : '<i class="bi bi-exclamation-triangle-fill"></i> JPEG · màu có thể lệch';
    b.title = isLossless() ? 'Ảnh không nén — màu trùng screen.get_color của XXTouch.' : 'Ảnh JPEG bị nén: giữa vùng màu đều lệch ~1, sát mép chữ/viền có thể lệch hàng chục. Bấm "Chụp PNG chuẩn" để lấy màu chính xác.';
    $('#inPngShot').hidden = !I.dev;
  }
  // Độ ổn định của 1 điểm: chênh lệch lớn nhất (theo kênh R/G/B) giữa điểm và 8 điểm quanh nó (bán kính 2px).
  // Nhỏ = vùng màu đều, tìm màu trên phone chắc ăn; lớn = sát mép chữ/viền, dễ trượt khi giao diện lệch 1px.
  function stability(x, y) {
    const c = pix(x, y); if (c == null) return null; let m = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const o = pix(x + dx, y + dy); if (o == null || (!dx && !dy)) continue;
      m = Math.max(m, Math.abs((o >> 16) - (c >> 16)), Math.abs(((o >> 8) & 255) - ((c >> 8) & 255)), Math.abs((o & 255) - (c & 255)));
    }
    return m;
  }
  const stabCls = (m) => (m == null ? '' : m <= 6 ? 'ok' : m <= 24 ? 'mid' : 'bad');
  const stabTip = (m) => (m == null ? '' : m <= 6 ? `Ổn định (lệch quanh ±${m}) — điểm tốt` : m <= 24 ? `Hơi sát mép (lệch quanh ±${m}) — dùng được, nên chọn chỗ đều màu hơn` : `Sát mép chữ/viền (lệch quanh ±${m}) — dễ trượt, nên chọn chỗ khác`);
  $('#inPngShot').onclick = async () => {
    if (!I.dev) return; const b = $('#inPngShot'); b.disabled = true; const keep = { pts: I.pts.map((p) => ({ x: p.x, y: p.y })), reg: I.reg };
    b.innerHTML = '<span class="spinner-border spinner-border-sm"></span><span> Đang chụp…</span>';
    try {
      const r = await api(`/device/${encodeURIComponent(I.dev)}/screenshot-request`, { body: { format: 'png' } });
      await openInspector(r.imageId, keep);
      toast(isLossless() ? `Đã chụp PNG — ${keep.pts.length ? 'đã đọc lại màu ' + keep.pts.length + ' điểm' : 'màu chuẩn 100%'}` : 'Phone chỉ trả JPG — màu vẫn có thể lệch', isLossless() ? 'success' : 'warning');
      if (typeof loadImages === 'function') try { loadImages(); } catch (_) {}
    } catch (e) { toast('Không chụp được: ' + e.message, 'danger'); }
    finally { b.disabled = false; b.innerHTML = '<i class="bi bi-camera"></i><span> Chụp PNG chuẩn</span>'; }
  };
  $('#mInsp').addEventListener('shown.bs.modal', () => fitZoom());
  $('#mInsp').addEventListener('hidden.bs.modal', () => { loupe.style.display = 'none'; I.data = null; });

  /* ---- thu phóng ---- */
  function setZoom(z, keep) {
    if (!I.W) return; const st = $('#inStage');
    const prev = I.zoom; I.zoom = Math.max(0.05, Math.min(16, z));
    $('#inWrap').style.width = Math.round(I.W * I.zoom) + 'px'; $('#inWrap').style.height = Math.round(I.H * I.zoom) + 'px';
    if (keep) { const k = I.zoom / prev; st.scrollLeft = (st.scrollLeft + keep.x) * k - keep.x; st.scrollTop = (st.scrollTop + keep.y) * k - keep.y; }
    drawOv();
  }
  function fitZoom() { if (!I.W) return; const st = $('#inStage'); const z = Math.min((st.clientWidth - 24) / I.W, (st.clientHeight - 24) / I.H); setZoom(z > 0 ? Math.min(z, 4) : 1); }
  $('#inZoomFit').onclick = fitZoom; $('#inZoom1').onclick = () => setZoom(1);
  $('#inZoomIn').onclick = () => setZoom(I.zoom * 1.25); $('#inZoomOut').onclick = () => setZoom(I.zoom / 1.25);
  $('#inStage').addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return; e.preventDefault();
    const r = $('#inStage').getBoundingClientRect(); setZoom(I.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), { x: e.clientX - r.left, y: e.clientY - r.top });
  }, { passive: false });

  /* ---- vẽ lớp phủ: khung OCR, vùng, điểm màu ---- */
  function drawOv() {
    if (!I.W) return; octx.clearRect(0, 0, I.W, I.H);
    const u = 1 / I.zoom; // 1 px màn hình
    if (I.ocr && $('[data-ipane="text"]').hidden === false) {
      I.ocr.lines.forEach((l, i) => {
        const hot = i === I.hoverLine; octx.lineWidth = (hot ? 3 : 1.5) * u;
        octx.strokeStyle = hot ? '#f59e0b' : 'rgba(56,189,248,.9)'; octx.fillStyle = hot ? 'rgba(245,158,11,.18)' : 'rgba(56,189,248,.08)';
        octx.fillRect(l.x, l.y, l.w, l.h); octx.strokeRect(l.x, l.y, l.w, l.h);
      });
    }
    const R = I.drag && I.drag.rect ? I.drag.rect : I.reg;
    if (R) {
      octx.fillStyle = 'rgba(0,0,0,.35)'; // làm tối phần ngoài vùng
      octx.fillRect(0, 0, I.W, R[1]); octx.fillRect(0, R[3] + 1, I.W, I.H - R[3] - 1); octx.fillRect(0, R[1], R[0], R[3] - R[1] + 1); octx.fillRect(R[2] + 1, R[1], I.W - R[2] - 1, R[3] - R[1] + 1);
      octx.setLineDash([6 * u, 4 * u]); octx.lineWidth = 2 * u; octx.strokeStyle = '#22c55e'; octx.strokeRect(R[0], R[1], R[2] - R[0] + 1, R[3] - R[1] + 1); octx.setLineDash([]);
      const lab = `${R[0]},${R[1]} → ${R[2]},${R[3]}  (${R[2] - R[0] + 1}×${R[3] - R[1] + 1})`;
      octx.font = `600 ${12 * u}px Inter,system-ui,sans-serif`; const tw = octx.measureText(lab).width;
      const ly = R[1] - 20 * u >= 0 ? R[1] - 20 * u : R[3] + 4 * u;
      octx.fillStyle = '#22c55e'; octx.fillRect(R[0], ly, tw + 10 * u, 18 * u); octx.fillStyle = '#04120a'; octx.fillText(lab, R[0] + 5 * u, ly + 13 * u);
    }
    I.pts.forEach((p, i) => {
      const r = 7 * u; octx.lineWidth = 2 * u;
      octx.strokeStyle = '#000'; octx.beginPath(); octx.arc(p.x + 0.5, p.y + 0.5, r + u, 0, 7); octx.stroke();
      octx.strokeStyle = '#fff'; octx.beginPath(); octx.arc(p.x + 0.5, p.y + 0.5, r, 0, 7); octx.stroke();
      octx.font = `700 ${11 * u}px Inter,system-ui,sans-serif`; const s = String(i + 1); const tw = octx.measureText(s).width;
      octx.fillStyle = '#ef4444'; octx.fillRect(p.x + r, p.y - r - 12 * u, tw + 8 * u, 14 * u); octx.fillStyle = '#fff'; octx.fillText(s, p.x + r + 4 * u, p.y - r - 1.5 * u);
    });
  }

  /* ---- con trỏ + kính lúp ---- */
  function setCur(p) {
    I.cur = p; const c = p ? pix(p.x, p.y) : null;
    $('#inCur .sw').style.background = c == null ? 'transparent' : '#' + hex6(c);
    $('#inCur .txt').innerHTML = p && c != null ? `<b>${p.x}, ${p.y}</b> <code>0x${hex6(c)}</code> <span class="text-secondary">rgb(${c >> 16}, ${(c >> 8) & 255}, ${c & 255})</span>` : 'Rê chuột lên ảnh để xem toạ độ &amp; màu';
  }
  function drawLoupe(p, cx, cy) {
    if (!p || !I.data) { loupe.style.display = 'none'; return; }
    const N = 11; const S = 12; lctx.imageSmoothingEnabled = false; lctx.clearRect(0, 0, 132, 132);
    lctx.fillStyle = '#111'; lctx.fillRect(0, 0, 132, 132);
    lctx.drawImage(cv, p.x - 5, p.y - 5, N, N, 0, 0, N * S, N * S);
    lctx.strokeStyle = 'rgba(255,255,255,.12)'; lctx.lineWidth = 1;
    for (let i = 1; i < N; i++) { lctx.beginPath(); lctx.moveTo(i * S + 0.5, 0); lctx.lineTo(i * S + 0.5, 132); lctx.moveTo(0, i * S + 0.5); lctx.lineTo(132, i * S + 0.5); lctx.stroke(); }
    lctx.strokeStyle = '#000'; lctx.lineWidth = 3; lctx.strokeRect(5 * S, 5 * S, S, S); lctx.strokeStyle = '#fff'; lctx.lineWidth = 1.5; lctx.strokeRect(5 * S, 5 * S, S, S);
    const c = pix(p.x, p.y); const m = stability(p.x, p.y);
    loupe.querySelector('.dd-loupe-cap').innerHTML = `<span class="dd-stab ${stabCls(m)}"></span> ${p.x}, ${p.y} · 0x${hex6(c || 0)}`;
    loupe.style.display = 'block';
    const w = loupe.offsetWidth; const h = loupe.offsetHeight;
    let lx = cx + 22; let ly = cy + 22; if (lx + w > innerWidth - 8) lx = cx - w - 22; if (ly + h > innerHeight - 8) ly = cy - h - 22;
    loupe.style.left = Math.max(8, lx) + 'px'; loupe.style.top = Math.max(8, ly) + 'px';
  }
  const posOf = (e) => { const r = cv.getBoundingClientRect(); return { x: Math.min(I.W - 1, Math.max(0, Math.floor((e.clientX - r.left) * I.W / r.width))), y: Math.min(I.H - 1, Math.max(0, Math.floor((e.clientY - r.top) * I.H / r.height))) }; };

  /* ---- bấm = lấy điểm · Ctrl + kéo = khoanh vùng ---- */
  const wrap = $('#inWrap');
  wrap.addEventListener('pointerdown', (e) => {
    if (!I.data || e.button > 0) return;
    const p = posOf(e);
    if (e.ctrlKey || e.metaKey || I.regMode) { e.preventDefault(); wrap.setPointerCapture(e.pointerId); I.drag = { a: p, rect: null, region: true }; }
    else I.drag = { a: p, sx: e.clientX, sy: e.clientY, region: false };
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!I.data) return; const p = posOf(e); setCur(p);
    if (e.pointerType === 'mouse' || (I.drag && I.drag.region)) drawLoupe(p, e.clientX, e.clientY);
    if (I.drag && I.drag.region) { const a = I.drag.a; I.drag.rect = [Math.min(a.x, p.x), Math.min(a.y, p.y), Math.max(a.x, p.x), Math.max(a.y, p.y)]; drawOv(); }
  });
  wrap.addEventListener('pointerleave', () => { if (!(I.drag && I.drag.region)) loupe.style.display = 'none'; });
  const endDrag = (e) => {
    const d = I.drag; I.drag = null; if (!d) return;
    if (d.region) {
      loupe.style.display = 'none';
      if (d.rect && d.rect[2] - d.rect[0] >= 3 && d.rect[3] - d.rect[1] >= 3) { I.reg = d.rect; renderReg(); toast(`Vùng: ${I.reg.join(', ')}`); }
      drawOv(); return;
    }
    if (e.type === 'pointerup' && Math.abs(e.clientX - d.sx) < 5 && Math.abs(e.clientY - d.sy) < 5) {
      const p = posOf(e); const c = pix(p.x, p.y); if (c == null) return;
      I.pts.push({ x: p.x, y: p.y, c }); renderPts(); drawOv(); setITab('color');
      if (e.pointerType !== 'mouse') { setCur(p); drawLoupe(p, e.clientX, e.clientY); setTimeout(() => { loupe.style.display = 'none'; }, 1200); }
    }
  };
  wrap.addEventListener('pointerup', endDrag); wrap.addEventListener('pointercancel', endDrag);
  const ctrlCls = (e) => wrap.classList.toggle('ctrl', !!(e.ctrlKey || e.metaKey) || I.regMode);
  document.addEventListener('keydown', ctrlCls); document.addEventListener('keyup', ctrlCls);
  $('#inRegMode').onclick = () => { I.regMode = !I.regMode; $('#inRegMode').classList.toggle('active', I.regMode); wrap.classList.toggle('ctrl', I.regMode); wrap.classList.toggle('regmode', I.regMode); };

  /* ---- vùng ---- */
  function renderReg() {
    const R = I.reg; $('#inRegTxt').textContent = R ? `${R.join(', ')}  (${R[2] - R[0] + 1}×${R[3] - R[1] + 1})` : 'chưa khoanh — giữ Ctrl rồi kéo trên ảnh';
    $('#inReg').classList.toggle('has', !!R); ['#inRegCopy', '#inRegOcr', '#inRegClr'].forEach((s) => { $(s).disabled = !R; });
    const lb = $('#inOcrLbl'); if (lb) lb.textContent = R ? 'Đọc vùng' : 'Đọc cả ảnh';
    $('#inOcr').title = R ? `Đọc chữ trong vùng ${R.join(', ')} (bỏ khoanh vùng để đọc cả ảnh)` : 'Đọc chữ cả ảnh';
    renderCode();
  }
  $('#inRegCopy').onclick = () => I.reg && copyText(I.reg.join(', '), 'toạ độ vùng');
  $('#inRegClr').onclick = () => { I.reg = null; renderReg(); drawOv(); };
  $('#inRegOcr').onclick = () => { setITab('text'); runOcr(false, true); };

  /* ---- điểm màu + code Lua ---- */
  function renderPts() {
    $('#inPtCnt').textContent = I.pts.length; $('#inPtClr').disabled = !I.pts.length; $('#inCopy').disabled = !I.pts.length;
    $('#inPts').innerHTML = I.pts.map((p, i) => { const m = stability(p.x, p.y); return `<div class="dd-pt"><span class="n">${i + 1}</span><span class="sw" style="background:#${hex6(p.c)}"></span>
      <code class="xy">${p.x}, ${p.y}</code><code class="hx">0x${hex6(p.c)}</code><span class="dd-stab ${stabCls(m)}" title="${stabTip(m)}"></span>
      <button class="btn btn-sm btn-outline-secondary icon" data-pcopy="${i}" title="Copy x, y, 0xRRGGBB"><i class="bi bi-clipboard"></i></button>
      <button class="btn btn-sm btn-outline-danger icon" data-pdel="${i}" title="Xoá điểm"><i class="bi bi-x-lg"></i></button></div>`; }).join('')
      || '<div class="dd-insp-empty">Chưa có điểm — bấm lên ảnh để lấy toạ độ + màu.</div>';
    renderCode();
  }
  function renderCode() {
    const sim = Math.max(1, Math.min(100, Number($('#inSim').value) || 90)); const f = $('#inFmt').value;
    const P = I.pts; if (!P.length) { $('#inCode').textContent = ''; return; }
    const w = (n) => String(n).padStart(4, ' ');
    const tbl = '{\n' + P.map((p) => `  {${w(p.x)}, ${w(p.y)}, 0x${hex6(p.c)}},`).join('\n') + '\n}';
    const R = I.reg || [0, 0, I.W - 1, I.H - 1];
    let s;
    if (f === 'list') s = P.map((p) => `${p.x}, ${p.y}, 0x${hex6(p.c)}`).join('\n');
    else if (f === 'table') s = tbl;
    else if (f === 'is') s = `if screen.is_colors(${tbl.replace(/\n/g, '\n')}, ${sim}) then\n  -- đúng màn hình\nend`;
    else s = `local x, y = screen.find_color(${tbl}, ${sim}, ${R.join(', ')})\nif x ~= -1 then\n  touch.tap(x, y)\nend`;
    $('#inCode').textContent = s;
  }
  $('#inPts').addEventListener('click', (e) => {
    const c = e.target.closest('[data-pcopy]'); if (c) { const p = I.pts[+c.dataset.pcopy]; copyText(`${p.x}, ${p.y}, 0x${hex6(p.c)}`, 'điểm màu'); return; }
    const d = e.target.closest('[data-pdel]'); if (d) { I.pts.splice(+d.dataset.pdel, 1); renderPts(); drawOv(); }
  });
  $('#inPtClr').onclick = () => { I.pts = []; renderPts(); drawOv(); };
  $('#inSim').oninput = () => { ls.set('dd_insp_sim', $('#inSim').value); renderCode(); };
  $('#inFmt').onchange = () => { ls.set('dd_insp_fmt', $('#inFmt').value); renderCode(); };
  $('#inCopy').onclick = () => copyText($('#inCode').textContent, 'code');

  /* ---- tab ---- */
  function setITab(t) {
    $$('#mInsp [data-itab]').forEach((b) => b.classList.toggle('active', b.dataset.itab === t));
    $$('#mInsp [data-ipane]').forEach((p) => { p.hidden = p.dataset.ipane !== t; });
    drawOv();
  }
  $$('#mInsp [data-itab]').forEach((b) => { b.onclick = () => setITab(b.dataset.itab); });

  /* ---- OCR ---- */
  async function runOcr(refresh, useRoi) {
    if (!I.id) return; const lang = $('#inLang').value; ls.set('dd_ocr_lang', lang);
    const roi = useRoi && I.reg ? I.reg : null; I.lastRoi = roi;
    const btns = ['#inOcr', '#inOcrRe', '#inRegOcr']; btns.forEach((s) => { $(s).disabled = true; });
    $('#inOcrMeta').innerHTML = `<span class="spinner-border spinner-border-sm"></span> Đang đọc chữ${roi ? ' trong vùng ' + roi.join(', ') : ' cả ảnh'}…`;
    try {
      const q = new URLSearchParams({ lang }); if (roi) q.set('roi', roi.join(',')); if (refresh) q.set('refresh', '1');
      const r = (await api(`/image/${encodeURIComponent(I.id)}/ocr?${q}`)).ocr; I.ocr = r; I.hoverLine = -1;
      $('#inLnCnt').textContent = r.lines.length;
      $('#inOcrMeta').innerHTML = `${r.lines.length} dòng · ${esc(r.engine)} · ngôn ngữ <b>${esc(r.lang)}</b>${r.roi ? ' · vùng ' + r.roi.join(', ') : ''}${r.cached ? ' · <span class="text-secondary">đã lưu ' + fmt(r.ocrAt) + '</span>' : ''}`
        + (r.fallback ? `<div class="text-warning mt-1"><i class="bi bi-exclamation-triangle"></i> Server OCR đa ngôn ngữ (3011) không chạy — đang dùng OCR Windows dự phòng (${esc((r.langs || []).join(', ') || '?')}); chữ có dấu có thể sai.</div>` : '');
      $('#inLines').innerHTML = r.lines.map((l, i) => `<div class="dd-line" data-li="${i}">
        <div class="t">${esc(l.text)}</div>
        <div class="m"><code title="Tâm dòng — toạ độ để tap">${l.cx}, ${l.cy}</code><span class="text-secondary">[${l.x}, ${l.y}, ${l.x + l.w - 1}, ${l.y + l.h - 1}]</span>${l.conf != null ? `<span class="cf">${Math.round(l.conf * 100)}%</span>` : ''}
          <span class="ms-auto d-flex gap-1"><button class="btn btn-sm btn-outline-secondary icon" data-lcopy="${i}" title="Copy chữ"><i class="bi bi-fonts"></i></button>
          <button class="btn btn-sm btn-outline-secondary icon" data-ltap="${i}" title="Copy toạ độ tâm (x, y)"><i class="bi bi-hand-index"></i></button>
          <button class="btn btn-sm btn-outline-secondary icon" data-lreg="${i}" title="Copy vùng x1, y1, x2, y2"><i class="bi bi-bounding-box"></i></button></span></div></div>`).join('')
        || '<div class="dd-insp-empty">Không thấy chữ nào.</div>';
      $('#inCopyText').disabled = !r.lines.length; drawOv();
    } catch (e) { $('#inOcrMeta').innerHTML = `<span class="text-danger"><i class="bi bi-x-circle"></i> ${esc(e.message)}</span>`; }
    finally { $('#inOcr').disabled = false; $('#inOcrRe').disabled = !I.ocr; $('#inRegOcr').disabled = !I.reg; }
  }
  // Có khoanh vùng -> chỉ đọc trong vùng; KHÔNG khoanh vùng mới đọc FULL ảnh.
  $('#inOcr').onclick = () => runOcr(false, !!I.reg);
  $('#inOcrRe').onclick = () => runOcr(true, !!I.reg);
  $('#inLang').onchange = () => { ls.set('dd_ocr_lang', $('#inLang').value); if (I.id) { setITab('text'); runOcr(false, !!I.reg); } };
  $('#inCopyText').onclick = () => I.ocr && copyText(I.ocr.text, 'toàn bộ chữ');
  $('#inLines').addEventListener('mouseover', (e) => { const d = e.target.closest('[data-li]'); const i = d ? +d.dataset.li : -1; if (i !== I.hoverLine) { I.hoverLine = i; drawOv(); } });
  $('#inLines').addEventListener('mouseleave', () => { I.hoverLine = -1; drawOv(); });
  $('#inLines').addEventListener('click', (e) => {
    const L = (k) => { const b = e.target.closest(`[data-${k}]`); return b ? I.ocr.lines[+b.getAttribute(`data-${k}`)] : null; };
    let l;
    if ((l = L('lcopy'))) return copyText(l.text, 'chữ');
    if ((l = L('ltap'))) return copyText(`${l.cx}, ${l.cy}`, 'toạ độ tâm');
    if ((l = L('lreg'))) return copyText(`${l.x}, ${l.y}, ${l.x + l.w - 1}, ${l.y + l.h - 1}`, 'vùng chữ');
    const d = e.target.closest('[data-li]'); if (d) { const x = I.ocr.lines[+d.dataset.li]; const st = $('#inStage'); st.scrollTo({ left: (x.cx * I.zoom) - st.clientWidth / 2, top: (x.cy * I.zoom) - st.clientHeight / 2, behavior: 'smooth' }); I.hoverLine = +d.dataset.li; drawOv(); }
  });

  /* ================= PHIÊN DEBUG / CLAUDE CONSOLE ================= */
  $('#seSt').innerHTML = '<option value="">Mọi trạng thái</option>' + STATUSES.map((s) => `<option>${s}</option>`).join('');
  let curSes = null;
  async function loadSessions() {
    const ss = (await api('/sessions?status=' + $('#seSt').value)).sessions;
    $('#seList').innerHTML = ss.map((s) => `<div class="dd-ses ${s.sessionId === curSes ? 'active' : ''}" data-ses="${s.sessionId}">
      <div class="d-flex justify-content-between gap-2"><b class="small">#${s.deviceId} ${esc(s.deviceName || '')}</b><span class="badge text-bg-${ST_CLS[s.status]}">${s.status}</span></div>
      <div class="small text-secondary text-truncate">${esc(s.request || s.title || '')}</div><div class="small text-secondary">${fmt(s.updatedAt)}</div></div>`).join('')
      || '<div class="state-box"><i class="bi bi-terminal"></i><div class="state-title">Chưa có phiên</div></div>';
    if (curSes) loadSession(curSes);
  }
  let sesSig = '';
  async function loadSession(id, auto) {
    curSes = id; $$('.dd-ses').forEach((x) => x.classList.toggle('active', x.dataset.ses === id));
    const s = (await api('/session/' + id)).session;
    const sig = [id, s.updatedAt, s.status, s.actions.length, s.events.length, s.images.length, s.timeline.length].join('|');
    if (auto && sig === sesSig) return; sesSig = sig;
    const block = (t, v) => (v ? `<h6 class="mt-3">${t}</h6><div class="dd-pre">${esc(v)}</div>` : '');
    $('#seDetail').innerHTML = `
      <div class="d-flex flex-wrap gap-2 align-items-center mb-2"><h6 class="m-0">Phiên ${esc(s.sessionId.slice(0, 8))} · #${s.deviceId} ${esc(s.device ? s.device.name : '')} <span class="mono small text-secondary">${esc(s.device ? s.device.host : '')}</span></h6>
        <span class="badge text-bg-${ST_CLS[s.status]} ms-auto">${s.status}</span>${s.layer ? `<span class="badge text-bg-secondary">${esc(s.layer)}</span>` : ''}
        <button class="btn btn-sm btn-outline-info" id="seShot"><i class="bi bi-camera"></i> Chụp ảnh mới</button></div>
      ${block('Yêu cầu', s.request)}${block('Phân tích của Claude', s.analysis)}${block('Nguyên nhân', s.rootCause)}${block('Phương án FIX', s.fixPlan)}${block('Kết quả kiểm tra', s.result)}
      <h6 class="mt-3">Thao tác (${s.actions.length})</h6>
      ${s.actions.map((a) => `<div class="dd-act"><div class="d-flex flex-wrap gap-2 align-items-center"><span class="badge text-bg-secondary">${a.kind}</span><b class="small">#${a.actionId} ${esc(a.title)}</b>
        <span class="ms-auto small">${a.needsApproval ? `Duyệt: <b>${a.approval}</b>${a.approvedBy ? ' bởi ' + esc(a.approvedBy) : ''} · ` : ''}${esc(a.status)}</span>
        ${a.needsApproval && a.approval === 'PENDING' ? `<button class="btn btn-sm btn-success" data-ap="${a.actionId}">Duyệt</button><button class="btn btn-sm btn-outline-danger" data-rj="${a.actionId}">Từ chối</button>` : ''}</div>
        ${a.detail ? `<div class="dd-pre mt-1">${esc(a.detail)}</div>` : ''}${a.output ? `<div class="dd-pre mt-1">${esc(a.output)}</div>` : ''}</div>`).join('') || '<div class="small text-secondary">Chưa có.</div>'}
      ${s.images.length ? `<h6 class="mt-3">Screenshot (${s.images.length})</h6><div class="dd-imgs dd-imgs-sm">${s.images.map((im) => `<img src="${imgUrl(im.imageId)}" data-simg="${im.imageId}">`).join('')}</div>` : ''}
      <h6 class="mt-3">Log nhận từ phone (${s.events.length})</h6><div class="dd-scroll">${s.events.map((e) => `<div class="dd-tl"><a href="#" data-sev="${esc(e.eventId)}">${fmt(e.createdAt)} ${esc(e.eventType)}/${esc(e.category)}</a> ${esc(String(e.message || '').slice(0, 200))}</div>`).join('') || '<div class="small text-secondary">—</div>'}</div>
      <details class="mt-3 dd-details"><summary><h6 class="d-inline m-0">Nhật ký phiên (${s.timeline.length})</h6></summary><div class="dd-scroll mt-2">${s.timeline.map((t) => `<div class="dd-tl ${t.level}">${fmt(t.ts)} [${esc(t.event)}] ${esc(t.actor || '')} ${esc(t.message || '')}</div>`).join('')}</div></details>`;
    $$('#seDetail [data-simg]').forEach((x) => { x.onclick = () => openImages(s.images.filter((i) => i.imageId === x.dataset.simg), 'Ảnh phiên'); });
    $$('#seDetail [data-sev]').forEach((x) => { x.onclick = (ev) => { ev.preventDefault(); openEvent(x.dataset.sev); }; });
    const act = (yes) => guard(async (ev) => { const id = ev.currentTarget.dataset.ap || ev.currentTarget.dataset.rj; await api(`/session/${s.sessionId}/approve`, { body: { actionId: Number(id), approve: yes } }); toast(yes ? 'Đã duyệt' : 'Đã từ chối'); loadSession(s.sessionId); });
    $$('#seDetail [data-ap]').forEach((b) => { b.onclick = act(true); }); $$('#seDetail [data-rj]').forEach((b) => { b.onclick = act(false); });
    $('#seShot').onclick = guard(async () => { await api(`/device/${s.deviceId}/screenshot-request`, { body: { sessionId: s.sessionId } }); toast('Đã chụp, gắn vào phiên'); loadSession(s.sessionId); });
  }
  $('#seSt').onchange = guard(loadSessions); $('#seReload').onclick = guard(loadSessions);
  $('#seList').addEventListener('click', guard(async (e) => { const x = e.target.closest('[data-ses]'); if (x) await loadSession(x.dataset.ses); }));

  /* ================= IP BANNED ================= */
  let bips = []; const bpPick = new Set();
  const bpQs = (extra) => { const p = new URLSearchParams(); const c = $('#bpCountry').value; const d = $('#bpDays').value; const q = $('#bpQ').value.trim(); if (c) p.set('country', c); if (d) p.set('days', d); if (q) p.set('q', q); for (const [k, v] of Object.entries(extra || {})) p.set(k, v); return p.toString(); };
  async function loadBanned() {
    const r = await api('/banned-ips?' + bpQs({ detail: '1', limit: '5000' }));
    bips = r.items; bpPick.clear(); $('#bpAll').checked = false; $('#bpDelSel').disabled = true;
    const b = $('#bipBadge'); b.textContent = r.total; b.classList.toggle('d-none', !r.total);
    const sel = $('#bpCountry'); const cur = sel.value;
    const cs = Object.entries(r.countries).sort((a, x) => x[1] - a[1]);
    sel.innerHTML = '<option value="">Mọi quốc gia</option>' + cs.filter(([c]) => c !== '?').map(([c, n]) => `<option value="${esc(c)}">${esc(c)} (${n})</option>`).join('');
    sel.value = cur;
    $('#bpSum').innerHTML = `Tổng <b>${r.total}</b> IP · đang hiển thị <b>${r.matched}</b>${cs.length ? ' · ' + cs.slice(0, 12).map(([c, n]) => `${esc(c === '?' ? 'Không rõ' : c)}: ${n}`).join(' · ') : ''}`;
    $('#bpBody').innerHTML = bips.map((x) => `<tr>
      <td><input type="checkbox" class="form-check-input" data-bp="${esc(x.ip)}"></td>
      <td class="mono fw-semibold">${esc(x.ip)}</td>
      <td>${x.country ? `<span class="badge text-bg-secondary">${esc(x.country)}</span>` : '<span class="text-secondary small">—</span>'}</td>
      <td>${x.reports > 1 ? `<span class="badge text-bg-danger">${x.reports}</span>` : x.reports}</td>
      <td class="small">${x.lastAccount ? `<span class="dd-acc" title="${esc(x.lastAccount)}">${esc(x.lastAccount)}</span>` : '<span class="text-secondary">—</span>'}${x.accounts > 1 ? ` <span class="badge rounded-pill text-bg-secondary" title="Số acc đã báo IP này">${x.accounts} acc</span>` : ''}</td>
      <td class="small">${x.lastDeviceId ? `#${x.lastDeviceId} ${esc(x.lastDeviceName || '')}` : '<span class="text-secondary">API</span>'}${x.devices > 1 ? ` <span class="text-secondary">(+${x.devices - 1})</span>` : ''}</td>
      <td class="small">${esc(x.lastApp || '')}</td>
      <td class="small dd-msg"><div class="dd-clamp" title="${esc(x.lastReason || '')}">${esc(x.lastReason || '')}</div></td>
      <td class="small text-nowrap">${fmtAgo(x.firstAt)}</td>
      <td class="small text-nowrap">${fmtAgo(x.lastAt)}</td>
      <td class="text-end text-nowrap"><button class="btn btn-sm btn-outline-secondary icon" data-bph="${esc(x.ip)}" title="Lịch sử báo"><i class="bi bi-clock-history"></i></button><button class="btn btn-sm btn-outline-danger icon" data-bpd="${esc(x.ip)}" title="Xoá IP này"><i class="bi bi-trash3"></i></button></td></tr>`).join('')
      || '<tr><td colspan="11"><div class="state-box"><i class="bi bi-shield-check"></i><div class="state-title">Chưa có IP nào bị báo</div></div></td></tr>';
  }
  let bpTimer = null;
  $('#bpQ').oninput = () => { clearTimeout(bpTimer); bpTimer = setTimeout(guard(loadBanned), 300); };
  $('#bpCountry').onchange = guard(loadBanned); $('#bpDays').onchange = guard(loadBanned); $('#bpReload').onclick = guard(loadBanned);
  $('#bpAll').onchange = () => { $$('#bpBody [data-bp]').forEach((c) => { c.checked = $('#bpAll').checked; if (c.checked) bpPick.add(c.dataset.bp); else bpPick.delete(c.dataset.bp); }); $('#bpDelSel').disabled = !bpPick.size; };
  const delIps = async (ips, label) => { if (!(await askConfirm({ title: 'Xoá IP banned?', subject: label, message: 'IP sẽ bị gỡ khỏi danh sách loại trừ.', confirmText: 'Xoá', confirmIcon: 'bi-trash3' }))) return; const r = await api('/banned-ips/delete', { body: { ips } }); toast(`Đã xoá ${r.deleted} IP`); loadBanned(); };
  $('#bpBody').addEventListener('click', guard(async (e) => {
    const c = e.target.closest('[data-bp]'); if (c) { if (c.checked) bpPick.add(c.dataset.bp); else bpPick.delete(c.dataset.bp); $('#bpDelSel').disabled = !bpPick.size; return; }
    const d = e.target.closest('[data-bpd]'); if (d) return delIps([d.dataset.bpd], d.dataset.bpd);
    const hh = e.target.closest('[data-bph]'); if (hh) return openBipHistory(hh.dataset.bph);
  }));
  $('#bpDelSel').onclick = guard(() => delIps([...bpPick], `${bpPick.size} IP đã chọn`));
  $('#bpDelAll').onclick = guard(async () => {
    if (!(await askConfirm({ title: 'Xoá TẤT CẢ IP banned?', subject: `${bips.length ? $('#bipBadge').textContent + ' IP' : 'Toàn bộ danh sách'}`, message: 'Không khôi phục được.', confirmText: 'Xoá tất cả', confirmIcon: 'bi-trash3' }))
      || !(await askConfirm({ title: 'Xác nhận lần 2', subject: 'Xoá toàn bộ danh sách IP banned', message: 'Bạn chắc chắn? Thao tác này không thể hoàn tác.', confirmText: 'Xoá tất cả', confirmIcon: 'bi-trash3' }))) return;
    const r = await api('/banned-ips/delete', { body: { all: true } }); toast(`Đã xoá ${r.deleted} IP`); loadBanned();
  });
  $$('[data-exp]').forEach((a) => { a.onclick = guard(async (e) => {
    e.preventDefault(); const k = a.dataset.exp;
    if (k === 'copy') { const t = await (await fetch('/api/device-debug/banned-ips?' + bpQs({ format: 'txt' }), { credentials: 'same-origin' })).text(); await copyText(t, `${t.split('\n').filter(Boolean).length} IP`); return; }
    const ex = k === 'txtc' ? { format: 'txt', withCountry: '1' } : { format: k };
    location.href = '/api/device-debug/banned-ips?' + bpQs({ ...ex, download: '1' });
  }); });
  const mBip = new bootstrap.Modal($('#mBip'));
  async function openBipHistory(ip) {
    const r = await api('/banned-ip/history?ip=' + encodeURIComponent(ip));
    $('#bipTitle').textContent = `Lịch sử báo — ${ip}`; $('#bipFoot').innerHTML = '';
    $('#bipBodyM').innerHTML = `<div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr><th>Thời gian</th><th>Máy</th><th>Quốc gia</th><th>App</th><th>Acc</th><th>Lý do</th><th>Nguồn</th></tr></thead><tbody>${r.reports.map((x) => `<tr><td class="small text-nowrap">${fmt(x.at)}</td><td class="small">${x.deviceId ? '#' + x.deviceId + ' ' + esc(x.deviceName || '') : '—'}</td><td>${esc(x.country || '')}</td><td class="small">${esc(x.app || '')}</td><td class="small">${esc(x.account || '')}</td><td class="small dd-msg">${esc(x.reason || '')}</td><td class="small">${esc(x.source)}</td></tr>`).join('')}</tbody></table></div>`;
    mBip.show();
  }
  $('#bpAdd').onclick = () => {
    $('#bipTitle').textContent = 'Thêm IP banned (thủ công)';
    $('#bipBodyM').innerHTML = `<label class="form-label small mb-1">Mỗi dòng: <code>IP</code> hoặc <code>IP|Quốc gia</code> (VD: 1.2.3.4|VN)</label><textarea id="bipIn" class="form-control mono" rows="8"></textarea>
      <div class="row g-2 mt-1"><div class="col-6"><input id="bipApp" class="form-control form-control-sm" placeholder="App (tuỳ chọn)"></div><div class="col-6"><input id="bipReason" class="form-control form-control-sm" placeholder="Lý do (tuỳ chọn)"></div></div>`;
    $('#bipFoot').innerHTML = '<button class="btn btn-sm btn-info" id="bipSave"><i class="bi bi-save"></i> Lưu</button>';
    $('#bipSave').onclick = guard(async () => {
      const items = $('#bipIn').value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { const [ip, country] = l.split(/[|,;\t ]+/); return { ip, country, app: $('#bipApp').value.trim() || undefined, reason: $('#bipReason').value.trim() || undefined }; });
      if (!items.length) return;
      const r = await api('/banned-ip', { body: { items } }); mBip.hide(); toast(`Đã lưu ${r.count} IP`); loadBanned();
    });
    mBip.show();
  };
  $('#bpCheck').onclick = () => {
    $('#bipTitle').textContent = 'Lọc danh sách IP — loại trừ IP đã bị ban';
    $('#bipBodyM').innerHTML = '<label class="form-label small mb-1">Dán danh sách IP cần kiểm tra (mỗi dòng / cách nhau bởi dấu phẩy)</label><textarea id="bipIn" class="form-control mono" rows="8"></textarea><div id="bipRes" class="mt-3"></div>';
    $('#bipFoot').innerHTML = '<button class="btn btn-sm btn-info" id="bipRun"><i class="bi bi-funnel"></i> Kiểm tra</button>';
    $('#bipRun').onclick = guard(async () => {
      const r = await api('/banned-ip/check', { body: { ips: $('#bipIn').value.split(/[\s,;]+/).filter(Boolean) } });
      $('#bipRes').innerHTML = `<div class="row g-2"><div class="col-md-6"><h6 class="text-success">IP sạch (${r.clean.length}) <button class="btn btn-sm btn-outline-success" id="bipCopy">Sao chép</button></h6><div class="dd-pre">${esc(r.clean.join('\n'))}</div></div>
        <div class="col-md-6"><h6 class="text-danger">Đã bị ban (${r.banned.length})</h6><div class="dd-pre">${esc(r.banned.map((x) => `${x.ip}${x.country ? ' | ' + x.country : ''} · ${x.reports} lần`).join('\n'))}</div></div></div>${r.invalid.length ? `<div class="small text-warning mt-2">Không hợp lệ (${r.invalid.length}): ${esc(r.invalid.slice(0, 50).join(', '))}</div>` : ''}`;
      $('#bipCopy').onclick = guard(async () => { await copyText(r.clean.join('\n'), `${r.clean.length} IP sạch`); });
    });
    mBip.show();
  };

  /* ================= CÀI ĐẶT ================= */
  async function loadSettings() {
    const s = (await api('/settings')).settings;
    $('#stDays').value = s.retentionDays; $('#stCap').value = s.maxStorageMB; $('#stImg').value = s.maxImageMB; $('#stUrl').value = s.serverUrl; $('#stEff').textContent = s.effectiveServerUrl;
    if (!devices.length) await loadDevices();
  }
  $('#stSave').onclick = guard(async () => { await api('/settings', { body: { retentionDays: Number($('#stDays').value), maxStorageMB: Number($('#stCap').value), maxImageMB: Number($('#stImg').value), serverUrl: $('#stUrl').value.trim() } }); toast('Đã lưu'); loadSettings(); });
  $('#stClean').onclick = guard(async () => { if (!(await askConfirm({ title: 'Dọn dữ liệu cũ ngay?', message: `Xoá lỗi + ảnh quá ${$('#stDays').value} ngày và ảnh vượt dung lượng tối đa.`, confirmText: 'Dọn ngay', confirmIcon: 'bi-trash3' }))) return; const r = await api('/cleanup', { body: {} }); toast(`Đã xoá ${r.removedImages} ảnh`); });
  $('#agDl').onclick = () => { location.href = `/api/device-debug/device/${$('#agDev').value}/agent`; };
  $('#agRot').onclick = guard(async () => { if (!(await askConfirm({ title: 'Tạo lại Device Token?', subject: $('#agDev').selectedOptions[0] ? $('#agDev').selectedOptions[0].textContent : '', message: 'Token cũ ngừng hoạt động ngay — dpm_debug.lua trên máy đó phải tải lại.', confirmText: 'Tạo lại', confirmIcon: 'bi-key' }))) return; await api(`/device/${$('#agDev').value}/token-rotate`, { body: {} }); toast('Đã tạo lại Device Token'); });

  async function refresh() {
    try {
      if (tab === 'devices') await loadDevices();
      else if (tab === 'events') { if (!devices.length) await loadDevices(); await loadEvents(); }
      else if (tab === 'images') { if (!devices.length) await loadDevices(); await loadImages(); }
      else if (tab === 'sessions') await loadSessions();
      else if (tab === 'settings') await loadSettings();
      else if (tab === 'banned') await loadBanned();
    } catch (e) { toast(e.message, 'danger'); }
  }
  // Mở hộp thoại chồng nhau (Chi tiết lỗi -> Ảnh -> Soi màu): đóng hộp trên thì hộp dưới vẫn cuộn được + backdrop đúng lớp.
  document.addEventListener('show.bs.modal', (e) => {
    const open = [...document.querySelectorAll('.modal.show')].filter((m) => m !== e.target); if (!open.length) return;
    const top = Math.max(...open.map((m) => Number(getComputedStyle(m).zIndex) || 1055)); e.target.style.zIndex = String(top + 20);
  });
  document.addEventListener('shown.bs.modal', (e) => { const bs = document.querySelectorAll('.modal-backdrop'); const z = e.target.style.zIndex; if (z && bs.length) bs[bs.length - 1].style.zIndex = String(Number(z) - 5); });
  document.addEventListener('hidden.bs.modal', (e) => { e.target.style.zIndex = ''; if (document.querySelector('.modal.show')) document.body.classList.add('modal-open'); });
  const modalOpen = () => !!document.querySelector('.modal.show');
  setTimeout(loadKpiExtra, 400); setInterval(() => { if (!document.hidden) loadKpiExtra(); }, 60000);
  // Tự làm mới mỗi 8 giây — BỎ QUA khi đang mở hộp thoại (tránh giật / mất vị trí cuộn).
  setInterval(() => { if (document.hidden || modalOpen()) return; if (tab === 'events' && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('#evBody'))) loadEvents().catch(() => {}); if (tab === 'devices') loadDevices().catch(() => {}); if (tab === 'sessions' && curSes) loadSession(curSes, true).catch(() => {}); }, 8000);
  showTab(tab);
})();
