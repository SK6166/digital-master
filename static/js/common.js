(function () {
  "use strict";
  const App = (window.App = window.App || {});

  App.esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  App.pad = function (n) { return String(n).padStart(2, "0"); };
  App.now = function () {
    const d = new Date();
    return App.pad(d.getHours()) + ":" + App.pad(d.getMinutes()) + ":" + App.pad(d.getSeconds());
  };
  App.fmt = function (v) {
    if (!v) return "—";
    const d = new Date(v);
    if (isNaN(d)) return String(v);
    return App.pad(d.getDate()) + "." + App.pad(d.getMonth() + 1) + "." + d.getFullYear() +
      " " + App.pad(d.getHours()) + ":" + App.pad(d.getMinutes());
  };
  App.fmtDate = function (v) {
    if (!v) return "—";
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[3] + "." + m[2] + "." + m[1];
    const d = new Date(v);
    if (isNaN(d)) return String(v);
    return App.pad(d.getDate()) + "." + App.pad(d.getMonth() + 1) + "." + d.getFullYear();
  };
  App.dtLocal = function (v) {
    if (!v) return "";
    const d = new Date(v);
    if (isNaN(d)) return String(v);
    return d.getFullYear() + "-" + App.pad(d.getMonth() + 1) + "-" + App.pad(d.getDate()) +
      "T" + App.pad(d.getHours()) + ":" + App.pad(d.getMinutes());
  };
  App.STATUS = {
    new: ["Не выдано", ""], issued: ["Выдано", "info"], accepted: ["В работе", "warn"],
    done: ["Готово", "ok"], problem: ["Проблема", "bad"], closed: ["Закрыто", ""]
  };
  App.REASONS = [
    "Устарел чертёж", "Не хватает материала или заготовки",
    "Неисправно оборудование", "Другая причина"
  ];
  App.EVENTS = {
    issued: "Выдача", doc_opened: "Открыт документ", read: "Ознакомление",
    accepted: "Принято в работу", done: "Выполнено", problem: "Проблема",
    problem_resolved: "Проблема разобрана", closed: "Задание закрыто",
    reopened: "Задание открыто заново"
  };

  class Api {
    constructor(storeKey, useSession) {
      this.key = storeKey || "dm_token";
      this.useSession = useSession !== false;
    }
    get token() {
      const s = this.useSession ? sessionStorage : localStorage;
      return s.getItem(this.key) || "";
    }
    set token(v) {
      const s = this.useSession ? sessionStorage : localStorage;
      if (v) s.setItem(this.key, v); else s.removeItem(this.key);
    }
    _headers(withJson) {
      const headers = { Accept: "application/json" };
      if (withJson) headers["Content-Type"] = "application/json";
      if (this.token) headers.Authorization = "Bearer " + this.token;
      return headers;
    }
    async _read(r) {
      if (!r.ok) {
        let detail = "HTTP " + r.status;
        try {
          const d = await r.json();
          if (d.detail) detail = Array.isArray(d.detail) ? JSON.stringify(d.detail) : d.detail;
        } catch (e) { /* ignore */ }
        throw new Error(detail);
      }
      if (r.status === 204) return null;
      return r.json();
    }
    async req(path, method, body) {
      let r;
      try {
        r = await fetch(path, {
          method: method || "GET",
          headers: this._headers(body !== undefined),
          body: body === undefined ? undefined : JSON.stringify(body)
        });
      } catch (e) { throw new Error("Нет связи с сервером"); }
      return this._read(r);
    }
    async form(path, method, formData) {
      let r;
      try {
        r = await fetch(path, {
          method: method || "POST",
          headers: this._headers(false),
          body: formData
        });
      } catch (e) { throw new Error("Нет связи с сервером"); }
      return this._read(r);
    }
    get(p) { return this.req(p, "GET"); }
    post(p, b) { return this.req(p, "POST", b); }
    patch(p, b) { return this.req(p, "PATCH", b); }
    put(p, b) { return this.req(p, "PUT", b); }
    del(p) { return this.req(p, "DELETE"); }
  }
  App.Api = Api;

  App.ws = function (path, onMessage) {
    let socket = null, timer = null, closed = false;
    function open() {
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      try {
        socket = new WebSocket(proto + "//" + location.host + path);
        socket.onmessage = function (e) {
          try { onMessage(JSON.parse(e.data)); } catch (_) { /* ignore */ }
        };
        socket.onclose = function () { if (!closed) timer = setTimeout(open, 2000); };
        socket.onerror = function () { try { socket.close(); } catch (_) { /* ignore */ } };
      } catch (e) { timer = setTimeout(open, 2000); }
    }
    open();
    return function () {
      closed = true;
      if (timer) clearTimeout(timer);
      if (socket) { try { socket.close(); } catch (_) { /* ignore */ } }
    };
  };

  App.toast = function (text) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(App.toast.t);
    App.toast.t = setTimeout(function () { el.hidden = true; }, 3200);
  };
  App.askNotifications = function () {
    if (!("Notification" in window)) {
      App.toast("Этот браузер не поддерживает уведомления");
      return;
    }
    if (Notification.permission === "default") {
      Notification.requestPermission().then(function (p) {
        App.toast(p === "granted" ? "Уведомления включены" : "Уведомления не разрешены");
      });
    } else {
      App.toast(Notification.permission === "granted"
        ? "Уведомления уже включены" : "Разрешите уведомления в настройках браузера");
    }
  };
  App.notify = function (title, text) {
    App.toast(title + (text ? " · " + text : ""));
    if ("Notification" in window && Notification.permission === "granted") {
      try { new Notification(title, { body: text || "" }); } catch (e) { /* ignore */ }
    }
  };
})();
