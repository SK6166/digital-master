(function () {
  "use strict";

  const api = new App.Api("dm_token", true);
  const app = document.getElementById("app");

  const S = {
    user: null, task: null, currentTaskId: null, myTasks: [],
    docIndex: 0, zoom: 1, reason: null, comment: "", problemView: false,
    showTasks: false
  };
  let stopWS = null;

  function statePill(st) {
    const p = App.STATUS[st] || [st, ""];
    return '<span class="pill ' + p[1] + '">' + App.esc(p[0]) + "</span>";
  }
  function taskNavHTML() {
    if (S.myTasks.length < 2 || !S.task) return "";
    const i = S.myTasks.findIndex(function (t) { return t.id === S.task.id; });
    if (i < 0) return "";
    return '<button class="btn sm" data-act="switch-relative" data-dir="-1"' +
      (i === 0 ? " disabled" : "") + ' title="Предыдущее задание">‹</button>' +
      '<span class="mono">' + (i + 1) + " / " + S.myTasks.length + "</span>" +
      '<button class="btn sm" data-act="switch-relative" data-dir="1"' +
      (i === S.myTasks.length - 1 ? " disabled" : "") + ' title="Следующее задание">›</button>';
  }
  function head(title) {
    return '<div class="wkhead"><div><div style="font-size:14px;opacity:.78">' +
      App.esc(S.user.fio || "Исполнитель") + " · " +
      App.esc(S.user.position || S.user.username) +
      '</div><b style="font-size:26px">' + App.esc(title) + "</b></div>" +
      '<div class="row">' + taskNavHTML() +
      '<button class="btn sm" data-act="my-tasks">Мои задания (' + S.myTasks.length + ')</button>' +
      '<div class="clock" id="clock">' + App.now() + "</div>" +
      '<button class="btn sm" data-act="logout">Выйти</button></div></div>';
  }
  function myTasksHTML() {
    const list = S.myTasks.length ? S.myTasks.map(function (t) {
      return '<button type="button" class="taskpick" data-act="switch-task" data-id="' + t.id +
        '" aria-current="' + (t.active ? "true" : "false") + '"><b>' +
        App.esc(t.product || "Изделие не указано") + "</b><span>" +
        App.esc(t.operation || "Операция не указана") + "</span>" +
        '<span class="meta">' + statePill(t.my_state) + '<span>Готово ' + t.done + " из " + t.total +
        '</span><span class="mono">Выдано ' + App.esc(App.fmt(t.issued_at)) + "</span></span>" +
        (t.active ? '<span class="pill info">Текущее задание</span>'
          : '<span class="hint">Нажмите, чтобы переключиться</span>') + "</button>";
    }).join("") : '<div class="empty">Вам пока не выдано ни одного задания</div>';
    return frame('<div class="wkmytasks"><h2>Мои задания</h2>' +
      '<div class="hint">Можно переключаться между заданиями в любой момент: ' +
      "принятое состояние сохраняется для каждого задания отдельно.</div>" +
      list + '<button type="button" class="btn big kiosk-secondary" style="max-width:440px" ' +
      'data-act="tasks-close">Вернуться к заданию</button></div>', "Мои задания");
  }
  function frame(body, title) {
    return '<div class="workwrap"><div class="monitor">' +
      head(title || "Монитор исполнителя") +
      body + "</div></div>";
  }
  function problemHTML() {
    return frame('<div class="wkproblem"><h2>Что случилось?</h2>' +
      '<div class="reasons">' + App.REASONS.map(function (r, i) {
        return '<button class="reason" data-act="reason" data-i="' + i + '" aria-pressed="' + (S.reason === r) + '">' +
          App.esc(r) + "</button>";
      }).join("") + "</div>" +
      '<div class="field"><label for="wcomment">Комментарий мастеру (по желанию)</label>' +
      '<textarea id="wcomment" class="textarea" placeholder="Коротко опишите, что не так">' + App.esc(S.comment) + "</textarea></div>" +
      '<div class="row"><button class="btn primary big" style="max-width:520px" data-act="problem-send"' +
      (S.reason ? "" : " disabled") + ">Отправить мастеру</button>" +
      '<button class="btn big kiosk-secondary" data-act="problem-cancel">Отмена</button></div></div>',
      "Сообщение о проблеме");
  }
  function idleHTML() {
    return frame('<div class="idle"><h2 style="font-size:30px">Заданий пока нет</h2>' +
      '<div style="font-size:19px">Как только мастер отправит задание, документ появится здесь.</div></div>');
  }
  function stateActions(t) {
    const st = t.my_state;
    const reply = t.my_reply
      ? '<div class="banner"><span><b>Ответ мастера:</b> ' + App.esc(t.my_reply) + "</span></div>" : "";
    if (st === "done") {
      return reply + '<div class="done-box"><h2>Задание выполнено</h2><div>Мастер видит статус.</div></div>';
    }
    if (st === "problem") {
      return '<div class="banner bad"><span>Мастер уведомлён: <b>' + App.esc(t.my_reason || "") +
        "</b>. Ждите указаний.</span></div>" + reply +
        '<button class="btn danger big" data-act="problem">Изменить сообщение</button>';
    }
    let html = reply + '<div class="actions">';
    if (st === "issued") {
      html += t.my_read_at
        ? '<div><span class="pill ok">Ознакомлен · ' + App.esc(App.fmt(t.my_read_at)) + "</span></div>"
        : '<button class="btn big" data-act="read">Ознакомлен с документацией</button>';
      html += '<button class="btn primary big" data-act="accept"' + (t.my_read_at ? "" : " disabled") +
        ">Принял задание</button>";
    } else if (st === "accepted") {
      html += '<button class="btn good big" data-act="done">Выполнено</button>';
    }
    html += '<button class="btn danger big" data-act="problem">Сообщить о проблеме</button></div>';
    return html;
  }
  function taskHTML(t) {
    const docs = t.issued_docs || [];
    if (!docs.length) return idleHTML();
    if (S.docIndex >= docs.length) S.docIndex = 0;
    const doc = docs[S.docIndex];
    const opened = t.opened_docs || [];
    const src = "/api/issued/" + doc.id + "/file?token=" + encodeURIComponent(api.token);
    const dl = "/api/issued/" + doc.id + "/download?token=" + encodeURIComponent(api.token);

    const docButtons = docs.map(function (d, i) {
      const isOpen = opened.indexOf(d.id) > -1;
      const isExtra = d.kind === "extra";
      const label = isExtra ? "↳ " + d.name + " · " + d.number : d.number + " · " + d.name;
      return '<button type="button" class="doc docbtn' + (isExtra ? " extra" : "") +
        '" data-act="open-doc" data-i="' + i + '" aria-pressed="' + (S.docIndex === i) +
        '"><span class="ic"></span><div class="tt"><b class="mono">' + App.esc(label) + "</b></div>" +
        '<span class="pill ' + (isOpen ? "ok" : "") + '">' + (isOpen ? "Открыт" : "Не открыт") + "</span></button>";
    }).join("");

    return frame('<div class="wkbody"><div class="wkviewer"><div class="tools">' +
      '<button class="btn sm" data-act="zoom-out" aria-label="Уменьшить">−</button>' +
      '<span class="mono">' + Math.round(S.zoom * 100) + "%</span>" +
      '<button class="btn sm" data-act="zoom-in" aria-label="Увеличить">+</button>' +
      '<span class="grow"></span><a class="btn sm" href="' + dl + '" download>Скачать PDF</a>' +
      (doc.kind === "extra"
        ? '<span class="pill info">Дополнительный документ</span>'
        : '<span class="pill info">вер. ' + App.esc(doc.version) + "</span>") + "</div>" +
      '<div class="pdfbox"><iframe class="viewer" title="Документ" src="' + src +
      '" style="transform:scale(' + S.zoom + ');transform-origin:top left"></iframe></div></div>' +
      '<div class="wkside"><div class="kv"><span class="k">Изделие</span><b>' + App.esc(t.product || "—") + "</b></div>" +
      '<div class="kv"><span class="k">Операция</span><b>' + App.esc(t.operation || "—") + "</b></div>" +
      '<div class="row"><div class="kv"><span class="k">Количество</span><b>' +
      App.esc(t.quantity == null ? "—" : t.quantity) + "</b></div></div>" +
      '<div class="row"><div class="kv"><span class="k">Дата начала</span><span class="mono">' +
      App.fmtDate(t.start_date) + '</span></div>' +
      '<div class="kv"><span class="k">Дата окончания</span><span class="mono">' +
      App.fmtDate(t.end_date) + "</span></div></div>" +
      '<div class="kv"><span class="k">Выдано</span><span class="mono">' + App.esc(App.fmt(t.issued_at)) + "</span></div>" +
      '<div class="kv"><span class="k">Комментарий мастера</span><span>' + App.esc(t.comment || "—") + "</span></div>" +
      '<div class="kv"><span class="k">Документы</span>' + docButtons + "</div>" +
      stateActions(t) + "</div></div>");
  }

  async function reloadTask() {
    const [task, myTasks] = await Promise.all([
      api.get("/api/my-task"), api.get("/api/my-tasks")
    ]);
    S.myTasks = myTasks || [];
    S.task = task;
    if (S.task && S.task.id !== S.currentTaskId) {
      S.currentTaskId = S.task.id;
      S.docIndex = 0;
    }
    if (S.task && S.docIndex >= (S.task.issued_docs || []).length) S.docIndex = 0;
    if (!S.myTasks.some(function (t) { return t.active; }) && S.task) {
      S.myTasks.forEach(function (t) { t.active = t.id === S.task.id; });
    }
  }
  function connect() {
    if (stopWS) stopWS();
    stopWS = App.ws("/ws/worker?token=" + encodeURIComponent(api.token), function (msg) {
      if (msg.type !== "update") return;
      if (msg.kind === "problem_resolved") {
        const d = msg.detail || {};
        if (d.reply) App.toast("Ответ мастера: " + d.reply);
        else App.toast(d.action === "return"
          ? "Мастер вернул задание в работу" : "Мастер подтвердил выполнение");
      } else if (msg.kind === "closed") {
        App.toast("Мастер закрыл задание");
      }
      reloadTask().then(render).catch(function () { /* ignore */ });
    });
  }
  async function ensureUser() {
    if (S.user) return true;
    if (!api.token) { location.replace("/"); return false; }
    try {
      S.user = await api.get("/api/me");
    } catch (e) {
      api.token = ""; location.replace("/"); return false;
    }
    if (S.user.must_change_password) {
      location.replace("/change-password");
      return false;
    }
    if (S.user.role !== "worker") {
      location.replace(S.user.role === "master" ? "/master" : "/");
      return false;
    }
    connect();
    await reloadTask();
    return true;
  }
  async function render() {
    if (!(await ensureUser())) return;
    if (S.showTasks) app.innerHTML = myTasksHTML();
    else if (S.problemView) app.innerHTML = problemHTML();
    else app.innerHTML = S.task ? taskHTML(S.task) : idleHTML();
  }

  async function onClick(e) {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    try {
      if (act === "logout") {
        if (stopWS) stopWS();
        api.token = ""; location.replace("/"); return;
      }
      if (!(await ensureUser())) return;
      if (act === "my-tasks") {
        S.showTasks = true; await render(); return;
      }
      if (act === "tasks-close") {
        S.showTasks = false; await render(); return;
      }
      if (act === "switch-task" || act === "switch-relative") {
        let targetId = act === "switch-task" ? Number(el.dataset.id) : null;
        if (act === "switch-relative" && S.task && S.myTasks.length) {
          const i = S.myTasks.findIndex(function (t) { return t.id === S.task.id; });
          const next = i + Number(el.dataset.dir);
          if (next >= 0 && next < S.myTasks.length) targetId = S.myTasks[next].id;
        }
        if (!targetId) return;
        if (targetId === S.currentTaskId) { S.showTasks = false; await render(); return; }
        await api.post("/api/my-task/switch", { task_id: targetId });
        S.showTasks = false; S.problemView = false;
        S.reason = null; S.comment = ""; S.docIndex = 0;
        await reloadTask(); await render(); App.toast("Задание переключено");
        return;
      }
      if (act === "open-doc") {
        const i = Number(el.dataset.i);
        const doc = S.task.issued_docs[i];
        S.docIndex = i;
        if ((S.task.opened_docs || []).indexOf(doc.id) < 0) {
          // issued_docs.id — идентификатор выданного снимка, его и пишем в журнал.
          await api.post("/api/events", { type: "doc_opened", document_id: doc.id });
          await reloadTask();
        }
        await render();
      } else if (act === "read") {
        await api.post("/api/events", { type: "read" });
        await reloadTask(); await render(); App.toast("Ознакомление отмечено");
      } else if (act === "accept") {
        await api.post("/api/events", { type: "accepted" });
        await reloadTask(); await render(); App.toast("Задание принято в работу");
      } else if (act === "done") {
        await api.post("/api/events", { type: "done" });
        await reloadTask(); await render(); App.toast("Задание выполнено");
      } else if (act === "problem") {
        S.reason = null; S.comment = ""; S.problemView = true; await render();
      } else if (act === "reason") {
        S.reason = App.REASONS[Number(el.dataset.i)]; await render();
      } else if (act === "problem-cancel") {
        S.problemView = false; await render();
      } else if (act === "problem-send") {
        const box = document.getElementById("wcomment");
        if (box) S.comment = box.value;
        await api.post("/api/events", { type: "problem", reason: S.reason, comment: S.comment });
        S.problemView = false; await reloadTask(); await render(); App.toast("Мастер получил сообщение");
      } else if (act === "zoom-in") {
        S.zoom = Math.min(2, S.zoom + 0.25); await render();
      } else if (act === "zoom-out") {
        S.zoom = Math.max(0.5, S.zoom - 0.25); await render();
      }
    } catch (err) {
      App.toast(err.message);
    }
  }

  document.addEventListener("click", onClick);
  setInterval(function () {
    const el = document.getElementById("clock");
    if (el) el.textContent = App.now();
  }, 1000);

  render();
})();
