/**
 * Universal Auto Dialer — Drop-in Browser SDK
 *
 * Allows ANY third-party website (CRM, loan portal, ERP, delivery console, etc.)
 * to connect its active browser tab to our Flutter mobile app & backend calling engine.
 *
 * Typical partner flow:
 *   1. Partner BACKEND calls POST /pairing/create with secret `X-API-Key`
 *      -> gets { code, qrPayload, webAccessToken }
 *   2. Partner WEBSITE shows the 6-digit `code` (or QR) to the agent.
 *   3. Agent enters `code` in our Flutter Mobile App.
 *   4. Partner WEBSITE initializes this SDK with `webAccessToken`:
 *
 *        const dialer = UniversalDialer.create({
 *          serverUrl: 'https://dialer-api.example.com',
 *          webAccessToken: '<token from partner backend>',
 *        });
 *        dialer.on('sessionStatus', s => console.log(s));
 *        dialer.on('paired', p => console.log('Mobile app paired!', p));
 *        dialer.on('campaignState', c => console.log(c));
 *        dialer.on('callUpdate', u => console.log(u));
 *        dialer.on('hangup', h => console.log('Hard hangup', h));
 *        dialer.connect();
 *
 *        const camp = await dialer.createCampaign({ name: 'Follow-ups', phones: ['+919876543210'] });
 *        await dialer.startCampaign(camp.id);
 *        await dialer.stopCampaign(camp.id); // Hard hangup
 *        await dialer.resumeCampaign(camp.id, { retryInterrupted: false });
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UniversalDialer = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  class UniversalDialerClient {
    /**
     * @param {{ serverUrl: string, webAccessToken: string, io?: any, heartbeatMs?: number }} options
     */
    constructor(options) {
      if (!options || !options.serverUrl || !options.webAccessToken) {
        throw new Error('UniversalDialer requires serverUrl and webAccessToken');
      }
      this.serverUrl = String(options.serverUrl).replace(/\/+$/, '');
      this.token = options.webAccessToken;
      this.ioFactory = options.io || (typeof window !== 'undefined' ? window.io : null);
      this.heartbeatMs = Math.max(3000, options.heartbeatMs || 5000);
      this.socket = null;
      this.hbTimer = null;
      this.listeners = new Map();
    }

    on(event, handler) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event).add(handler);
      return () => this.off(event, handler);
    }

    off(event, handler) {
      const set = this.listeners.get(event);
      if (set) set.delete(handler);
    }

    _emit(event, payload) {
      const set = this.listeners.get(event);
      if (!set) return;
      for (const fn of set) {
        try { fn(payload); } catch (err) { console.error('[UniversalDialer listener error]', err); }
      }
    }

    async _request(path, method = 'GET', body) {
      const res = await fetch(`${this.serverUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (!res.ok) {
        const msg = Array.isArray(data.message) ? data.message.join(', ') : (data.message || `HTTP ${res.status}`);
        throw new Error(msg);
      }
      return data;
    }

    /** Opens the authenticated WebSocket session and begins heartbeat leasing. */
    connect() {
      if (!this.ioFactory) {
        throw new Error('Socket.IO client not found. Include socket.io-client or pass options.io.');
      }
      if (this.socket) this.disconnect();

      const socket = this.ioFactory(this.serverUrl, {
        transports: ['websocket'],
        auth: { token: this.token },
      });
      this.socket = socket;

      socket.on('connect', () => {
        this._emit('connect', { connected: true });
        clearInterval(this.hbTimer);
        this.hbTimer = setInterval(() => {
          if (socket.connected) socket.emit('heartbeat');
        }, this.heartbeatMs);
      });

      socket.on('connected', data => {
        this._emit('connected', data);
        if (data && data.sessions) this._emit('sessionStatus', data.sessions);
      });
      socket.on('session_status', data => this._emit('sessionStatus', data));
      socket.on('heartbeat_ack', data => {
        if (data && data.sessions) this._emit('sessionStatus', data.sessions);
      });
      socket.on('paired', data => this._emit('paired', data));
      socket.on('campaign_state', data => this._emit('campaignState', data));
      socket.on('call_update', data => this._emit('callUpdate', data));
      socket.on('hangup', data => this._emit('hangup', data));
      socket.on('disconnect', reason => {
        clearInterval(this.hbTimer);
        this._emit('disconnect', { reason });
      });

      return this;
    }

    /** Closes the WebSocket session (backend stops any running campaign and triggers hard hangup). */
    disconnect() {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
      if (this.socket) {
        this.socket.disconnect();
        this.socket = null;
      }
    }

    /** Requests a fresh 6-digit pairing code to link our Flutter mobile app to this website. */
    requestPairingCode(partnerSite) {
      return this._request('/pairing/create', 'POST', { partnerSite });
    }

    getMe() { return this._request('/auth/me'); }
    listCampaigns() { return this._request('/campaigns'); }
    getCampaign(id) { return this._request(`/campaigns/${id}`); }
    createCampaign(payload) { return this._request('/campaigns', 'POST', payload); }
    addContacts(campaignId, payload) { return this._request(`/campaigns/${campaignId}/contacts`, 'POST', payload); }
    preFlight(campaignId) { return this._request(`/campaigns/${campaignId}/pre-flight`); }
    startCampaign(campaignId) { return this._request(`/campaigns/${campaignId}/start`, 'POST'); }
    resumeCampaign(campaignId, options = {}) {
      return this._request(`/campaigns/${campaignId}/resume`, 'POST', {
        retryInterrupted: Boolean(options.retryInterrupted),
      });
    }
    stopCampaign(campaignId) { return this._request(`/campaigns/${campaignId}/stop`, 'POST'); }
    getReport(campaignId) { return this._request(`/campaigns/${campaignId}/reports`); }
    setDisposition(campaignId, contactId, payload) {
      return this._request(`/campaigns/${campaignId}/contacts/${contactId}/disposition`, 'POST', payload);
    }
    addOptOut(phone, reason) {
      return this._request('/opt-outs', 'POST', { phone, reason });
    }
  }

  return {
    create(options) {
      return new UniversalDialerClient(options);
    },
    UniversalDialerClient,
  };
});
