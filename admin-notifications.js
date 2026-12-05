(() => {
  'use strict';
  const SUPABASE_URL = 'https://abagofwqjostilsilafk.supabase.co';
  const VAPID_PUBLIC_KEY = 'BLT-_i3dxQuZTg1-gWZBY2QsT5I2IHwIM96MjHZw8sIFotI24f5SCMymHgia-7ZYcXcwp9nlUVUKctcl5dq7dSk';
  let client = null;
  let channel = null;
  let notifications = [];
  let started = false;
  let audioContext = null;
  let soundEnabled = false;
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function addStyles() {
    if ($('dulon-admin-notification-style')) return;
    const style = document.createElement('style');
    style.id = 'dulon-admin-notification-style';
    style.textContent = `
      #dulonAdminNotificationBar{display:flex;align-items:center;justify-content:flex-end;gap:9px;margin:0 0 12px;position:relative;z-index:20}
      #dulonAdminNotificationButton{display:inline-flex;align-items:center;gap:8px;background:#102d60;color:#fff;border:1px solid #2d5c9b;border-radius:11px;padding:10px 14px;font-size:13px;font-weight:750;min-height:42px}
      #dulonAdminNotificationCount{display:none;align-items:center;justify-content:center;min-width:21px;height:21px;padding:0 5px;border-radius:20px;background:#e11d48;color:#fff;font-size:11px;font-weight:900}
      #dulonAdminNotificationPanel{display:none;position:fixed;right:max(12px,env(safe-area-inset-right));top:max(82px,calc(env(safe-area-inset-top) + 72px));width:min(420px,calc(100vw - 24px));height:min(620px,calc(100dvh - 100px - env(safe-area-inset-top)));max-height:calc(100dvh - 100px - env(safe-area-inset-top));overflow:hidden;background:#fff;border:1px solid #d8e2f0;border-radius:14px;box-shadow:0 14px 40px rgba(8,25,55,.24);color:#172b4d;z-index:2147483000;display:none;flex-direction:column}
      #dulonAdminNotificationPanel.open{display:flex}
      #dulonAdminNotificationPanel .dulon-admin-notif-head{flex:0 0 auto}
      #dulonAdminNotificationList{min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;flex:1 1 auto}
      @media(max-width:520px){#dulonAdminNotificationPanel{left:12px;right:12px;top:max(72px,calc(env(safe-area-inset-top) + 64px));width:auto;height:calc(100dvh - 88px - env(safe-area-inset-top));max-height:calc(100dvh - 88px - env(safe-area-inset-top));border-radius:12px}}
      .dulon-admin-notif-head{display:flex;align-items:center;justify-content:space-between;padding:13px 15px;border-bottom:1px solid #e6edf6;font-weight:850}
      .dulon-admin-notif-actions{display:flex;gap:6px;align-items:center}
      .dulon-admin-notif-actions button{padding:6px 8px;font-size:11px;background:#eef3fa;color:#17365f;border-radius:8px}
      .dulon-admin-notif-item{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #edf1f7;border-radius:0;background:#fff;color:#172b4d;padding:12px 15px;cursor:pointer}
      .dulon-admin-notif-item.unread{background:#f0f6ff}
      .dulon-admin-notif-item strong{display:block;font-size:13px;margin-bottom:3px}
      .dulon-admin-notif-item span{display:block;font-size:12px;line-height:1.4;color:#526581}
      .dulon-admin-notif-item small{display:block;margin-top:5px;color:#7b8ba4;font-size:10px}
      #dulonAdminNotificationSetup{display:flex;justify-content:flex-end;margin:0 0 12px}
      #dulonAdminNotificationSetup button{background:#eaf2ff;color:#17427b;border:1px solid #c8d9f2;border-radius:10px;padding:8px 11px;font-size:12px}
      #dulonAdminNotificationStatus{font-size:11px;color:#63748d;align-self:center;margin-right:6px}
      @media(max-width:520px){#dulonAdminNotificationButton{padding:9px 11px}#dulonAdminNotificationBar{margin-bottom:8px}}
    `;
    document.head.appendChild(style);
  }
  function mountUi() {
    if ($('dulonAdminNotificationBar')) return;
    const admin = $('admin');
    const heading = admin && admin.querySelector('.admin-heading');
    if (!heading) return;
    addStyles();
    const bar = document.createElement('div');
    bar.id = 'dulonAdminNotificationBar';
    bar.innerHTML = `
      <button type="button" id="dulonAdminNotificationButton" aria-expanded="false">
        <span aria-hidden="true">🔔</span><span>Notifications</span><span id="dulonAdminNotificationCount"></span>
      </button>
      <div id="dulonAdminNotificationPanel" role="region" aria-label="Notifications administrateur">
        <div class="dulon-admin-notif-head"><span>Notifications récentes</span>
          <div class="dulon-admin-notif-actions"><button type="button" id="dulonAdminMarkAllRead">Tout lire</button><button type="button" id="dulonAdminCloseNotifications">Fermer</button></div>
        </div>
        <div id="dulonAdminNotificationList"><p style="padding:14px;margin:0;font-size:12px;color:#64748b">Chargement…</p></div>
      </div>`;
    heading.insertAdjacentElement('afterend', bar);
    const notificationPanel = $('dulonAdminNotificationPanel');
    if (notificationPanel) document.body.appendChild(notificationPanel);
    const setup = document.createElement('div');
    setup.id = 'dulonAdminNotificationSetup';
    setup.innerHTML = '<span id="dulonAdminNotificationStatus">Alertes sonores et Push</span><button type="button" id="dulonAdminEnableAlerts">Activer les alertes sur ce téléphone</button>';
    bar.insertAdjacentElement('afterend', setup);
    $('dulonAdminNotificationButton').addEventListener('click', () => {
      const panel = $('dulonAdminNotificationPanel');
      const open = panel.classList.toggle('open');
      $('dulonAdminNotificationButton').setAttribute('aria-expanded', String(open));
    });
    $('dulonAdminCloseNotifications').addEventListener('click', closePanel);
    $('dulonAdminMarkAllRead').addEventListener('click', markAllRead);
    $('dulonAdminEnableAlerts').addEventListener('click', enableAlerts);
    document.addEventListener('click', (event) => {
      const panel = $('dulonAdminNotificationPanel');
      if (!bar.contains(event.target) && !(panel && panel.contains(event.target))) closePanel();
    });
  }
  function closePanel() {
    const panel = $('dulonAdminNotificationPanel');
    if (panel) panel.classList.remove('open');
    const button = $('dulonAdminNotificationButton');
    if (button) button.setAttribute('aria-expanded', 'false');
  }
  function formatDate(value) {
    try { return new Date(value).toLocaleString('fr-FR', {dateStyle:'short',timeStyle:'short'}); }
    catch (_) { return ''; }
  }
  function iconFor(type) {
    return type === 'affiliate_application' ? '👤' : type === 'deposit' ? '🟢' : type === 'withdrawal' ? '🔵' : '🔔';
  }
  function targetFor(row) {
    if (row.notification_type === 'affiliate_application') return '/admin-affiliation.html';
    return '/#admin';
  }
  function render() {
    const list = $('dulonAdminNotificationList');
    const count = $('dulonAdminNotificationCount');
    if (!list || !count) return;
    const unread = notifications.filter((n) => !n.read_at).length;
    count.textContent = unread > 99 ? '99+' : String(unread);
    count.style.display = unread ? 'inline-flex' : 'none';
    if (!notifications.length) {
      list.innerHTML = '<p style="padding:14px;margin:0;font-size:12px;color:#64748b">Aucune notification pour le moment.</p>';
      return;
    }
    list.innerHTML = notifications.map((n) => `
      <button type="button" class="dulon-admin-notif-item ${n.read_at ? '' : 'unread'}" data-notification-id="${escapeHtml(n.id)}" data-notification-url="${escapeHtml(targetFor(n))}">
        <strong>${iconFor(n.notification_type)} ${escapeHtml(n.title)}</strong>
        <span>${escapeHtml(n.message)}</span>
        <small>${escapeHtml(n.reference || '')} · ${escapeHtml(formatDate(n.created_at))}</small>
      </button>`).join('');
    list.querySelectorAll('[data-notification-id]').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = Number(button.dataset.notificationId);
        await markRead(id);
        const url = button.dataset.notificationUrl;
        if (url === '/admin-affiliation.html') location.href = url;
        else { closePanel(); if (location.hash !== '#admin') location.href = url; else if (window.loadDulonAdminDashboard) window.loadDulonAdminDashboard(); }
      });
    });
  }
  async function loadNotifications() {
    if (!client || !window.dulonAdminAuthorized) return;
    const { data, error } = await client.from('dulonbet_admin_notifications')
      .select('id,reference,notification_type,title,message,details,created_at,read_at')
      .order('created_at', {ascending:false}).limit(40);
    if (error) { console.error('DulonBet notifications:', error.message); return; }
    notifications = data || [];
    render();
  }
  async function markRead(id) {
    if (!client || !window.dulonAdminAuthorized) return;
    const { error } = await client.from('dulonbet_admin_notifications')
      .update({read_at:new Date().toISOString()}).eq('id', id).is('read_at', null);
    if (error) console.error('Lecture notification:', error.message);
    const row = notifications.find((n) => Number(n.id) === Number(id));
    if (row) row.read_at = new Date().toISOString();
    render();
  }
  async function markAllRead() {
    if (!client || !window.dulonAdminAuthorized) return;
    const ids = notifications.filter((n) => !n.read_at).map((n) => n.id);
    if (!ids.length) return;
    const { error } = await client.from('dulonbet_admin_notifications')
      .update({read_at:new Date().toISOString()}).in('id', ids);
    if (error) { console.error('Lecture notifications:', error.message); return; }
    notifications.forEach((n) => { if (!n.read_at) n.read_at = new Date().toISOString(); });
    render();
  }
  function playSound() {
    if (!soundEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioContext = audioContext || new Ctx();
      if (audioContext.state === 'suspended') audioContext.resume();
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(880, audioContext.currentTime);
      oscillator.frequency.setValueAtTime(660, audioContext.currentTime + 0.13);
      gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.12, audioContext.currentTime + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.32);
      oscillator.connect(gain); gain.connect(audioContext.destination);
      oscillator.start(); oscillator.stop(audioContext.currentTime + 0.34);
    } catch (error) { console.warn('Son des notifications indisponible', error); }
  }
  async function showBrowserNotification(row) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const registration = await navigator.serviceWorker.ready;
      await registration.showNotification('DulonBet — ' + row.title, {
        body: row.message,
        icon: '/icons/dulonbet-app.svg',
        badge: '/icons/dulonbet-app.svg',
        tag: 'dulonbet-' + row.id,
        data: { url: targetFor(row) },
        renotify: false
      });
    } catch (error) { console.warn('Notification navigateur indisponible', error); }
  }
  function onNewNotification(row) {
    if (!row || notifications.some((n) => Number(n.id) === Number(row.id))) return;
    notifications.unshift(row);
    notifications = notifications.slice(0, 40);
    render();
    playSound();
    showBrowserNotification(row);
  }
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const raw = atob((base64String + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  }
  async function enableAlerts() {
    const status = $('dulonAdminNotificationStatus');
    const button = $('dulonAdminEnableAlerts');
    button.disabled = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) { audioContext = audioContext || new Ctx(); await audioContext.resume(); soundEnabled = true; localStorage.setItem('dulonbet-admin-sound','1'); playSound(); }
      if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        status.textContent = 'Ce navigateur ne prend pas en charge les alertes Push.';
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        status.textContent = 'Autorise les notifications DulonBet dans les paramètres du navigateur.';
        return;
      }
      const registration = await navigator.serviceWorker.register('/sw.js?v=9', {updateViaCache:'none'});
      const existing = await registration.pushManager.getSubscription();
      const subscription = existing || await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
      const { data: { session } } = await client.auth.getSession();
      if (!session || !session.user) throw new Error('Session administrateur introuvable.');
      const json = subscription.toJSON();
      const { error } = await client.from('dulonbet_admin_push_subscriptions').upsert({
        user_id: session.user.id,
        endpoint: json.endpoint,
        p256dh: json.keys && json.keys.p256dh,
        auth: json.keys && json.keys.auth,
        updated_at: new Date().toISOString()
      }, {onConflict:'endpoint'});
      if (error) throw error;
      status.textContent = 'Alertes activées sur ce téléphone.';
      button.textContent = 'Alertes activées';
    } catch (error) {
      status.textContent = 'Activation impossible : ' + (error.message || 'réessaie plus tard');
      console.error('Activation Push DulonBet:', error);
    } finally { button.disabled = false; }
  }
  function startRealtime() {
    if (channel || !client) return;
    channel = client.channel('dulonbet-admin-notification-inbox')
      .on('postgres_changes', {event:'INSERT', schema:'public', table:'dulonbet_admin_notifications'}, (payload) => onNewNotification(payload.new))
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') loadNotifications();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') console.warn('Canal temps réel notifications :', status);
      });
  }
  async function startWhenAuthorized() {
    if (started || !window.dulonAdminAuthorized) return;
    client = window.dulonSupabaseClient;
    if (!client) return;
    started = true;
    mountUi();
    soundEnabled = localStorage.getItem('dulonbet-admin-sound') === '1';
    if (soundEnabled) {
      const status = $('dulonAdminNotificationStatus');
      if (status) status.textContent = 'Son activé sur ce téléphone';
    }
    await loadNotifications();
    startRealtime();
  }
  function watchAuth() {
    startWhenAuthorized();
    if (!started) window.setTimeout(watchAuth, 700);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchAuth);
  else watchAuth();
  window.addEventListener('focus', () => { if (window.dulonAdminAuthorized) loadNotifications(); });
})();