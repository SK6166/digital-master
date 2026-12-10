(function () {
  "use strict";

  const api = new App.Api("dm_token", true);
  const app = document.getElementById("app");
  const ORDER = ["new", "issued", "accepted", "done", "problem", "closed"];
  const COLORS = {
    new: "#9aa5b4", issued: "#2d5b87", accepted: "#a85f00",
    done: "#1d7a4c", problem: "#b3261e", closed: "#5d6877"
  };
  const NAV = [
    ["tasks", "Задания"], ["progress", "Ход выполнения"], ["problems", "Проблемы"],
    ["journal", "Журнал выдачи"], ["documents", "Документы КД/ТД"],
    ["users", "Пользователи"]
  ];

  const S = {
    user: null, tasks: [], workers: [], users: [], docs: [], journal: [],
    currentId: null, draft: null, picked: [], suggestions: [], search: "",
    workerSearch: "", workerOpen: false,
    filter: "all", day: "", shift: 1, problems: [],
    docManQuery: "", editDocId: null, editDoc: null, editUserId: null, editUser: null,
    extraDocQuery: "", extraDocSuggestions: [], extraDocOpen: false, extraSelectedId: null
  };
  let stopWS = null;

  function view() { return (location.hash || "#tasks").slice(1) || "tasks"; }
  function go(v) { if (view() === v) render(); else location.hash = v; }
  function findTask() { return S.tasks.find(function (t) { return t.id === S.currentId; }); }
  function val(id) { const el = document.getElementById(id); return el ? el.value : ""; }

  function workerLabel(w) {
    if (!w) return "Исполнитель не назначен";
    const fio = (w.fio || "").trim();
    const position = (w.position || "").trim();
    if (fio && position) return fio + " · " + position;
    return fio || position || ("Исполнитель #" + w.id);
  }
  function assignmentLabel(a) {
    if (!a) return "Исполнитель не назначен";
    const fio = (a.executor_fio || "").trim();
    const position = (a.position || "").trim();
    if (fio && position) return fio + " · " + position;
    return fio || position || workerLabel(S.workers.find(function (w) { return w.id === a.user_id; }));
  }
  function pill(st) {
    const p = App.STATUS[st] || [st, ""];
    return '<span class="pill ' + p[1] + '">' + App.esc(p[0]) + "</span>";
  }
  function problemKey(p) { return p.task_id + ":" + p.assignee_id; }
  function collectProblems() {
    const list = [];
    S.tasks.forEach(function (t) {
      if (t.status === "closed") return;
      (t.assignees || []).forEach(function (a) {
        if (a.state !== "problem") return;
        list.push({
          key: problemKey({ task_id: t.id, assignee_id: a.id }),
          task_id: t.id, assignee_id: a.id,
          executor_fio: a.executor_fio, position: a.position,
          reason: a.problem_reason, comment: a.problem_comment, at: a.problem_at,
          product: t.product, operation: t.operation
        });
      });
    });
    return list;
  }
  function segbar(t) {
    const c = t.counts, T = c.total || 1;
    return '<div class="seg" aria-label="Готово ' + c.done + ', в работе ' + c.accepted +
      ', проблема ' + c.problem + ', выдано ' + c.issued + ' из ' + c.total + '">' +
      '<i style="width:' + (c.done / T * 100) + '%;background:var(--ok)"></i>' +
      '<i style="width:' + (c.accepted / T * 100) + '%;background:#d58a1c"></i>' +
      '<i style="width:' + (c.problem / T * 100) + '%;background:var(--bad)"></i>' +
      '<i style="width:' + (c.issued / T * 100) + '%;background:var(--accent)"></i></div>';
  }

  function shell(v, title, body, actions) {
    const active = (v === "task" || v === "send") ? "tasks" : v;
    let problemNav = "";
    if (v !== "problems" && S.problems.length) {
      problemNav = '<div class="banner bad"><span><b>⚠ ' + S.problems.length +
        ' сообщений от исполнителей ждут решения.</b> Укажите причину и примите решение.</span>' +
        '<span class="row"><button class="btn sm" data-go="problems">Открыть список</button>' +
        ("Notification" in window && Notification.permission === "default"
          ? '<button class="btn sm" data-act="notify-enable">Включить уведомления</button>' : "") +
        "</span></div>";
    }
    return '<div class="shell"><aside class="side"><div class="brand"><i></i>Цифровой мастер</div>' +
      NAV.map(function (n) {
        const badge = n[0] === "problems" && S.problems.length
          ? ' <span class="badge">' + S.problems.length + "</span>" : "";
        return '<button class="nav" data-go="' + n[0] + '" aria-current="' + (active === n[0]) + '">' +
          n[1] + badge + "</button>";
      }).join("") +
      '<div class="me"><span>Логин: <b>' + App.esc(S.user ? S.user.username : "") + "</b></span>" +
      "<span>" + App.esc(S.user ? S.user.fio : "") + "</span>" +
      '<button class="btn sm" data-act="logout" style="margin-top:8px">Выйти</button></div></aside>' +
      '<main class="main"><div class="head"><h1>' + App.esc(title) + '</h1><div class="row">' +
      (actions || "") + "</div></div>" + problemNav + body + "</main></div>";
  }

  function cardHTML(t) {
    const assigned = (t.assignee_ids || []).map(function (id) {
      return workerLabel(S.workers.find(function (w) { return w.id === id; }));
    }).join(", ");
    const received = (t.assignees || []).map(assignmentLabel).join(", ");
    return '<button class="tcard" style="--stripe:' + (COLORS[t.status] || "#9aa5b4") +
      '" data-act="open-task" data-id="' + t.id + '"><b>' + App.esc(t.product || "Изделие не указано") +
      '</b><span class="muted">' + App.esc(t.operation || "Операция не указана") + "</span>" +
      '<div class="meta"><span>' + App.esc(received || assigned || "Исполнитель не назначен") + "</span>" + pill(t.status) + "</div>" +
      segbar(t) +
      '<div class="hint">Готово ' + t.counts.done + " из " + t.counts.total + "</div></button>";
  }

  function tasksHTML() {
    const cols = ORDER.map(function (st) {
      const items = S.tasks.filter(function (t) { return t.status === st && (S.filter === "all" || S.filter === st); });
      return '<section class="col" aria-label="' + App.STATUS[st][0] + '"><h3><span>' + App.STATUS[st][0] +
        "</span><span>" + items.length + "</span></h3>" +
        (items.length ? items.map(cardHTML).join("") : '<div class="hint" style="padding:8px">Заданий нет</div>') +
        "</section>";
    }).join("");
    const chips = [["all", "Все"]].concat(ORDER.map(function (st) { return [st, App.STATUS[st][0]]; }));
    return '<div class="row"><div class="field" style="width:190px"><label for="day">Дата</label>' +
      '<input id="day" type="date" class="input" value="' + App.esc(S.day) + '"></div>' +
      '<div class="field" style="width:150px"><label for="shift">Смена</label><select id="shift" class="select">' +
      '<option value="1"' + (S.shift === 1 ? " selected" : "") + '>1 смена</option>' +
      '<option value="2"' + (S.shift === 2 ? " selected" : "") + '>2 смена</option></select></div>' +
      '<div class="filters" role="group">' + chips.map(function (f) {
        return '<button class="f" data-act="filter" data-f="' + f[0] + '" aria-pressed="' + (S.filter === f[0]) + '">' + f[1] + "</button>";
      }).join("") + "</div></div>" + '<div class="board">' + cols + "</div>";
  }

  function docLinkHTML(d, label) {
    return '<a class="dl" href="/api/documents/' + d.id + "/file?token=" +
      encodeURIComponent(api.token) + '" target="_blank" rel="noopener">' + App.esc(label) + "</a>";
  }
  function extraLinkHTML(parentId, x) {
    return '<a class="dl" href="/api/documents/' + parentId + "/extras/" + x.id +
      "/file?token=" + encodeURIComponent(api.token) + '" target="_blank" rel="noopener">' +
      App.esc(x.name || x.number) + "</a>";
  }
  function docsHTML(t) {
    if (!t.docs.length) return '<div class="empty">Документы не привязаны</div>';
    return t.docs.map(function (d) {
      const extras = d.extras || [];
      return '<div class="doc"><span class="ic"></span><div class="tt"><b class="mono">' + App.esc(d.number) +
        "</b><span>" + App.esc(d.name) + '</span><span class="muted">вер. ' + App.esc(d.version) + "</span></div>" +
        docLinkHTML(d, "Просмотр") +
        '<button class="btn sm" data-act="rm-doc" data-id="' + d.id + '">Убрать</button></div>' +
        (extras.length
          ? '<div class="hint extra-inline">↳ Доп. документация: ' +
            extras.map(function (x) { return extraLinkHTML(d.id, x); }).join(", ") + "</div>"
          : "");
    }).join("");
  }

  function workerChipsHTML(editable) {
    const chosen = S.workers.filter(function (w) { return S.picked.indexOf(w.id) > -1; });
    if (!chosen.length) return '<div class="hint">Исполнители не выбраны</div>';
    return '<div class="pick-chips">' + chosen.map(function (w) {
      const label = App.esc(workerLabel(w));
      return editable
        ? '<button type="button" class="pick-chip" data-act="toggle-worker" data-id="' + w.id +
          '" title="Нажмите, чтобы убрать">' + label + " <span>×</span></button>"
        : '<span class="pick-chip">' + label + "</span>";
    }).join("") + "</div>";
  }

  function workerSuggestionsHTML() {
    const q = S.workerSearch.trim().toLowerCase();
    const list = S.workers.filter(function (w) {
      return !q || (w.fio || "").toLowerCase().indexOf(q) > -1 ||
        (w.position || "").toLowerCase().indexOf(q) > -1;
    });
    if (!list.length) return '<button type="button" class="btn" disabled>Ничего не найдено</button>';
    return list.map(function (w) {
      const on = S.picked.indexOf(w.id) > -1;
      return '<button type="button" data-act="toggle-worker" data-id="' + w.id +
        '" aria-pressed="' + on + '"><b>' + App.esc(w.fio || "Исполнитель #" + w.id) + "</b>" +
        '<span class="hintline">' + App.esc(w.position || "Должность не указана") + "</span>" +
        (on ? '<span class="pill info">Выбран</span>' : "") + "</button>";
    }).join("");
  }

  function renderWorkerSuggestions() {
    const box = document.getElementById("workerlist");
    if (!box) return;
    box.innerHTML = workerSuggestionsHTML();
    box.hidden = !S.workerOpen;
  }

  function workerPickHTML(t) {
    if (!S.workers.length) {
      return '<div class="empty">Нет пользователей с ролью «Исполнитель». Создайте их во вкладке «Пользователи».</div>';
    }
    const editable = t.status === "new";
    const chips = workerChipsHTML(editable);
    if (!editable) {
      return chips + '<div class="hint">Список исполнителей зафиксирован при выдаче.</div>';
    }
    return '<div class="worker-search">' +
      '<input id="workerq" class="input" autocomplete="off" placeholder="Поиск по ФИО или должности" value="' +
      App.esc(S.workerSearch) + '"><div class="searchlist" id="workerlist" hidden></div></div>' +
      chips + '<div class="hint">Список открывается при нажатии на поле. Можно выбрать нескольких: ' +
      "повторный выбор снимает отметку.</div>";
  }

  function taskHTML(t) {
    const canIssue = t.status === "new" && t.docs.length > 0;
    const d = S.draft;
    return '<div class="crumbs"><button data-go="tasks">Задания</button> / Карточка задания</div>' +
      '<div class="split"><div class="card" style="display:grid;gap:14px"><h2>Что нужно сделать</h2>' +
      '<div class="field"><label for="f-product">Изделие</label><input id="f-product" class="input" value="' + App.esc(d.product) + '" placeholder="Название изделия"></div>' +
      '<div class="field"><label for="f-operation">Операция</label><input id="f-operation" class="input" value="' + App.esc(d.operation) + '" placeholder="Название операции"></div>' +
      '<div class="field"><label>Исполнители</label>' + workerPickHTML(t) + "</div>" +
      '<div class="row"><div class="field grow"><label for="f-qty">Количество</label><input id="f-qty" class="input mono" inputmode="numeric" value="' + App.esc(d.quantity) + '" placeholder="шт."></div></div>' +
      '<div class="row"><div class="field grow"><label for="f-start">Дата начала</label><input id="f-start" type="date" class="input" value="' + App.esc(d.start_date) + '"></div>' +
      '<div class="field grow"><label for="f-end">Дата окончания</label><input id="f-end" type="date" class="input" value="' + App.esc(d.end_date) + '"></div></div>' +
      '<div class="field"><label for="f-comment">Комментарий для исполнителя</label><textarea id="f-comment" class="textarea" placeholder="Что важно знать до начала работы">' + App.esc(d.comment) + "</textarea></div></div>" +
      '<div style="display:grid;gap:14px"><div class="card" style="display:grid;gap:12px"><h2>Документация КД/ТД</h2>' +
      '<div class="search"><input class="input" id="docq" autocomplete="off" placeholder="Номер или название документа" value="' + App.esc(S.search) + '">' +
      '<div class="searchlist" id="doclist" hidden></div></div>' +
      '<div class="hint">Нажмите на поле поиска, чтобы открыть список документов; затем можно уточнить номер или название.</div>' +
      docsHTML(t) + "</div>" +
      '<div class="card" style="display:grid;gap:10px"><button class="btn primary big" style="min-height:56px;font-size:18px" data-act="to-send"' +
      (canIssue ? "" : " disabled") + ">Вывести на монитор</button>" +
      '<div class="hint">' + (canIssue ? "Следующий шаг: подтвердить получателей и отправить." : "Привяжите документ, чтобы продолжить.") + "</div>" +
      '<div class="row"><button class="btn" data-act="save"' + (t.status === "new" ? "" : " disabled") + ">Сохранить</button>" +
      (t.status === "new"
        ? '<button class="btn danger" data-act="delete-task">Удалить черновик</button>'
        : '<button class="btn danger" data-act="delete-task">Удалить задание</button>') + "</div>" +
      (t.status === "closed"
        ? '<button class="btn primary" data-act="reopen-task">Открыть заново</button>'
        : (t.status === "new" ? "" : '<button class="btn" data-act="close-task">Закрыть задание</button>')) +
      ((t.assignees || []).length ? '<button class="btn" data-go="progress">Ход выполнения</button>' : "") +
      ((t.assignees || []).some(function (a) { return a.state === "problem"; })
        ? '<button class="btn danger" data-go="problems">Разобрать проблему</button>' : "") +
      "</div></div></div>";
  }

  function recipientsHTML(list) {
    if (!list || !list.length) return '<div class="hint">Получатели не выбраны</div>';
    return '<div class="recipients">' + list.map(function (w) {
      const label = w.executor_fio !== undefined ? assignmentLabel(w) : workerLabel(w);
      return '<span class="rec">' + App.esc(label) + "</span>";
    }).join("") + "</div>";
  }

  function sendHTML(t) {
    const summary = '<div class="card" style="display:grid;gap:12px"><h2>Что отправляем</h2>' +
      '<div class="row">' + App.esc(t.product || "—") + " · " + App.esc(t.operation || "—") + "</div>" +
      t.docs.map(function (d) {
        const extras = d.extras || [];
        return '<div class="doc"><span class="ic"></span><div class="tt"><b class="mono">' + App.esc(d.number) +
          "</b><span>" + App.esc(d.name) + "</span></div>" + docLinkHTML(d, "Просмотр") + "</div>" +
          (extras.length ? '<div class="hint extra-inline">↳ Доп. документация: ' +
            extras.map(function (x) { return extraLinkHTML(d.id, x); }).join(", ") + "</div>" : "");
      }).join("") + '<button class="btn sm" data-go="task" style="justify-self:start">Изменить задание</button></div>';

    if (t.status !== "new") {
      return '<div class="split">' + summary +
        '<div class="card"><div class="done-box"><h2>Задание отправлено</h2>' +
        "<div>Мониторы получили задание в момент отправки. Время: <b class=\"mono\">" +
        App.esc(App.fmt(t.issued_at)) + "</b>.</div>" +
        '<div><b>Получили:</b></div>' + recipientsHTML(t.assignees) +
        '<div class="row"><button class="btn primary" data-go="progress">Ход выполнения</button>' +
        '<button class="btn" data-go="journal">Журнал выдачи</button>' +
        '<button class="btn" data-go="tasks">К заданиям</button></div></div></div></div>';
    }

    const chosen = S.workers.filter(function (w) { return S.picked.indexOf(w.id) > -1; });
    return '<div class="split">' + summary +
      '<div class="card" style="display:grid;gap:14px"><h2>Кто получит задачу</h2>' +
      recipientsHTML(chosen) +
      '<div class="hint">Можно выбрать нескольких исполнителей в выпадающем списке ниже. ' +
      'Задание уходит только по кнопке «Отправить».</div>' +
      workerPickHTML(t) +
      '<button class="btn primary big" style="min-height:60px;font-size:18px" data-act="send"' +
      (S.picked.length ? "" : " disabled") + ">Отправить выбранным исполнителям (" + S.picked.length + ")</button></div></div>";
  }

  function progressHTML() {
    let t = findTask();
    if (!t) t = S.tasks.find(function (x) { return x.issued_at; });
    if (!t || !(t.assignees || []).length) {
      return '<div class="card empty">Задание ещё не выдано, поэтому отслеживать пока нечего.<div style="margin-top:12px"><button class="btn primary" data-go="tasks">К заданиям</button></div></div>';
    }
    const rows = t.assignees.map(function (a) {
      return "<tr><td><b>" + App.esc(a.executor_fio || "—") + "</b></td><td>" + App.esc(a.position || "—") + "</td><td>" +
        (a.read_at ? '<span class="pill ok">Ознакомлен</span> <span class="mono muted">' + App.fmt(a.read_at) + "</span>" : '<span class="pill warn">Не ознакомлен</span>') +
        "</td><td>" + pill(a.state) + (a.problem_reason ? '<div class="hint">' + App.esc(a.problem_reason) + "</div>" : "") +
        '</td><td class="mono">' + App.fmt(a.accepted_at) + '</td><td class="mono">' + App.fmt(a.done_at) +
        '</td><td>' + (a.state === "problem"
          ? '<button class="btn sm danger" data-go="problems">Разобрать</button>' : "—") + "</td></tr>";
    }).join("");
    return '<div class="card" style="display:grid;gap:12px"><div class="row"><h2 class="grow">' +
      App.esc(t.product || "Изделие") + "</h2>" + pill(t.status) + "</div>" +
      '<div class="row"><span class="metric mono">' + (t.counts.total ? Math.round(t.counts.done / t.counts.total * 100) : 0) +
      '%</span><span class="muted">Готово ' + t.counts.done + " из " + t.counts.total + " исполнителей</span></div>" +
      segbar(t) + '<div class="row"><span class="pill ok">Готово ' + t.counts.done + '</span><span class="pill warn">В работе ' +
      t.counts.accepted + '</span><span class="pill info">Выдано ' + t.counts.issued + '</span><span class="pill bad">Проблема ' +
      t.counts.problem + '</span><span class="pill">Ознакомлены ' + t.counts.read + " из " + t.counts.total +
      '</span></div></div><div class="card tablewrap"><h2 style="margin-bottom:8px">По сотрудникам</h2>' +
      '<table style="min-width:880px"><thead><tr><th>Исполнитель</th><th>Должность</th><th>Ознакомление</th><th>Статус</th>' +
      "<th>Принял в</th><th>Выполнил в</th><th>Действие</th></tr></thead><tbody>" + rows + "</tbody></table></div>";
  }

  function problemsHTML() {
    if (!S.problems.length) {
      return '<div class="card empty">Неразобранных сообщений нет.<div style="margin-top:12px">' +
        '<button class="btn primary" data-go="tasks">К заданиям</button></div></div>';
    }
    const cards = S.problems.map(function (p) {
      return '<div class="card problem-card"><div class="row"><h2 class="grow">' +
        App.esc(p.product || "Задание #" + p.task_id) + "</h2>" + pill("problem") + "</div>" +
        '<div class="muted">' + App.esc(p.operation || "Операция не указана") + "</div>" +
        '<div class="kv"><span class="k">Исполнитель</span><b>' +
        App.esc(p.executor_fio || "—") + "</b>" +
        (p.position ? '<span class="muted">' + App.esc(p.position) + "</span>" : "") + "</div>" +
        '<div class="kv"><span class="k">Причина</span><b class="bad-text">' +
        App.esc(p.reason || "—") + "</b></div>" +
        (p.comment ? '<div class="kv"><span class="k">Комментарий</span><span>' +
          App.esc(p.comment) + "</span></div>" : "") +
        '<div class="hint">Получено: ' + App.esc(App.fmt(p.at)) + "</div>" +
        '<div class="field"><label for="preply-' + p.assignee_id +
        '">Ответ исполнителю (необязательно)</label>' +
        '<input id="preply-' + p.assignee_id + '" class="input" placeholder="Что делать дальше"></div>' +
        '<div class="row"><button class="btn primary" data-act="resolve" data-a="return" data-id="' +
        p.assignee_id + '" data-task="' + p.task_id + '">Вернуть в работу</button>' +
        '<button class="btn good" data-act="resolve" data-a="done" data-id="' + p.assignee_id +
        '" data-task="' + p.task_id + '">Подтвердить выполнение</button>' +
        '<button class="btn" data-act="open-task" data-id="' + p.task_id + '">Открыть задание</button>' +
        "</div></div>";
    }).join("");
    return '<div class="problem-list">' + cards + "</div>";
  }

  function journalHTML() {
    const rows = S.journal.map(function (j) {
      let extra = "";
      try {
        const p = JSON.parse(j.payload || "{}");
        if (p.reason) extra += " · " + App.esc(p.reason);
        if (p.action) extra += " · " + (p.action === "return"
          ? "возвращено в работу" : "выполнение подтверждено");
        if (p.reply) extra += " · Ответ: " + App.esc(p.reply);
      } catch (e) { /* ignore */ }
      return "<tr><td class=\"mono\">" + App.fmt(j.occurred_at) + "</td><td>" + App.esc(j.product || ("#" + j.task_id)) +
        "</td><td>" + App.esc(j.executor_fio || "—") + "</td><td>" + App.esc(j.position || "—") + "</td><td>" +
        App.esc(App.EVENTS[j.type] || j.type) + "</td><td>" + extra + "</td></tr>";
    }).join("");
    return '<div class="card tablewrap"><table style="min-width:760px"><thead><tr><th>Время</th><th>Задание</th>' +
      "<th>Исполнитель</th><th>Должность</th><th>Событие</th><th>Детали</th></tr></thead><tbody>" + rows +
      "</tbody></table>" + (rows ? "" : '<div class="empty">Событий пока нет. Выдайте задание исполнителю.</div>') + "</div>";
  }

  function extraSuggestionsHTML() {
    const linked = (S.editDoc && S.editDoc.extras || []).map(function (x) {
      return x.source_document_id;
    });
    const list = (S.extraDocSuggestions || []).filter(function (d) {
      return d.id !== S.editDocId && linked.indexOf(d.id) < 0;
    });
    if (!list.length) return '<button type="button" class="btn" disabled>Ничего не найдено</button>';
    return list.map(function (d) {
      const on = S.extraSelectedId === d.id;
      return '<button type="button" data-act="extra-pick-doc" data-id="' + d.id +
        '" aria-pressed="' + on + '"><b class="mono">' + App.esc(d.number) + "</b> · " +
        App.esc(d.name) + '<span class="hintline">вер. ' + App.esc(d.version) + "</span>" +
        (on ? '<span class="pill info">Выбран</span>' : "") + "</button>";
    }).join("");
  }

  function renderExtraSuggestions() {
    const box = document.getElementById("extralist");
    if (!box) return;
    box.innerHTML = extraSuggestionsHTML();
    box.hidden = !S.extraDocOpen;
  }

  async function loadExtraDocs(q) {
    S.extraDocSuggestions = await api.get(
      "/api/documents?query=" + encodeURIComponent(q || "")
    );
  }

  function extrasHTML(d) {
    const list = (d.extras || []).map(function (x) {
      return '<div class="extra-item"><div class="tt"><b class="mono">' + App.esc(x.number) +
        "</b><span>" + App.esc(x.name) + '</span><span class="muted">вер. ' +
        App.esc(x.version) + "</span></div>" +
        extraLinkHTML(d.id, x) +
        '<button class="btn sm danger" data-act="extra-remove" data-id="' + d.id +
        '" data-extra="' + x.id + '">Убрать ссылку</button></div>';
    }).join("");
    const selected = S.extraDocSuggestions.concat(S.docs).find(function (x) {
      return x && x.id === S.extraSelectedId;
    });
    return '<tr class="extras-row"><td colspan="7"><div class="extras-box">' +
      "<b>Дополнительная документация к " + App.esc(d.number) + "</b>" +
      '<div class="extra-list">' + (list || '<div class="hint">Дополнительных документов пока нет.</div>') + "</div>" +
      '<div class="extra-section"><b>Привязать документ из базы</b>' +
      '<div class="search extra-search"><input id="extraq" class="input" autocomplete="off" ' +
      'placeholder="Номер или название документа" value="' + App.esc(S.extraDocQuery) + '">' +
      '<div class="searchlist" id="extralist" hidden></div></div>' +
      '<div class="hint">' + (selected
        ? "Выбран: " + App.esc(selected.number + " · " + selected.name)
        : "Нажмите на поле поиска, выберите документ, затем нажмите «Привязать».") + "</div>" +
      '<button class="btn sm primary" data-act="extra-link" data-id="' + d.id + '"' +
      (S.extraSelectedId ? "" : " disabled") + ">Привязать выбранный</button></div>" +
      '<div class="extra-section"><b>Добавить новый документ в базу</b>' +
      '<div class="row"><div class="field grow"><label for="ex-num-' + d.id + '">Номер</label>' +
      '<input class="input" id="ex-num-' + d.id + '" placeholder="КД-1234.01/Д1"></div>' +
      '<div class="field grow"><label for="ex-name-' + d.id + '">Название</label>' +
      '<input class="input" id="ex-name-' + d.id + '" placeholder="Название документа"></div>' +
      '<div class="field" style="width:110px"><label for="ex-ver-' + d.id + '">Версия</label>' +
      '<input class="input" id="ex-ver-' + d.id + '" placeholder="1.0"></div></div>' +
      '<div class="row"><div class="field grow"><label for="ex-file-' + d.id + '">PDF</label>' +
      '<input class="input" type="file" id="ex-file-' + d.id + '" accept="application/pdf,.pdf"></div>' +
      '<button class="btn primary" data-act="extra-create" data-id="' + d.id +
      '" style="align-self:end">Добавить в базу и привязать</button></div>' +
      '<div class="hint">Документ создаётся в каталоге КД/ТД так же, как обычная загрузка, ' +
      "и сразу появляется в этом списке.</div></div>" +
      '<div class="hint">«Сохранить» в строке документа сохраняет правки и сворачивает список.</div>' +
      "</div></td></tr>";
  }

  function docRowHTML(d) {
    const count = (d.extras || []).length;
    if (S.editDocId === d.id) {
      const e = S.editDoc;
      return "<tr><td><input class=\"input\" id=\"de-number-" + d.id + "\" value=\"" + App.esc(e.number) + "\"></td>" +
        "<td><input class=\"input\" id=\"de-name-" + d.id + "\" value=\"" + App.esc(e.name) + "\"></td>" +
        "<td><input class=\"input\" id=\"de-version-" + d.id + "\" value=\"" + App.esc(e.version) + "\"></td>" +
        '<td><input type="file" id="de-file-' + d.id + '" accept="application/pdf,.pdf"></td>' +
        "<td class=\"mono\">" + App.esc(d.hash ? d.hash.slice(0, 10) + "…" : "—") + "</td>" +
        '<td class="mono">' + count + "</td>" +
        '<td class="row"><button class="btn sm primary" data-act="doc-save" data-id="' + d.id + '">Сохранить</button>' +
        '<button class="btn sm" data-act="doc-cancel">Отмена</button></td></tr>' + extrasHTML(d);
    }
    return '<tr><td class="mono">' + App.esc(d.number) + "</td><td>" + App.esc(d.name) + "</td>" +
      '<td class="mono">' + App.esc(d.version) + "</td>" +
      '<td class="mono">' + App.fmt(d.changed_at) + '</td><td class="mono">' +
      App.esc(d.hash ? d.hash.slice(0, 10) + "…" : "—") + '</td><td class="mono">' + count + "</td>" +
      '<td class="row"><a class="btn sm" href="/api/documents/' + d.id + "/file?token=" +
      encodeURIComponent(api.token) + '" target="_blank">PDF</a>' +
      '<button class="btn sm" data-act="doc-edit" data-id="' + d.id + '">Изменить</button>' +
      '<button class="btn sm danger" data-act="doc-delete" data-id="' + d.id + '">Удалить</button></td></tr>';
  }

  function docsTabHTML() {
    const q = S.docManQuery.trim().toLowerCase();
    const rows = S.docs.filter(function (d) {
      return !q || d.number.toLowerCase().indexOf(q) > -1 || d.name.toLowerCase().indexOf(q) > -1;
    });
    return '<div class="card" style="display:grid;gap:12px"><h2>Загрузить PDF</h2>' +
      '<div class="row"><div class="field grow"><label for="up-number">Номер</label><input id="up-number" class="input" placeholder="КД-1234.01"></div>' +
      '<div class="field grow"><label for="up-name">Название</label><input id="up-name" class="input" placeholder="Название документа"></div>' +
      '<div class="field" style="width:110px"><label for="up-version">Версия</label><input id="up-version" class="input" placeholder="1.0"></div></div>' +
      '<div class="row"><div class="field grow"><label for="up-file">Файл чертежа / документа</label><input id="up-file" type="file" accept="application/pdf,.pdf"></div>' +
      '<button class="btn primary" data-act="doc-upload" style="align-self:end">Загрузить</button></div>' +
      '<div class="hint">Дополнительные документы привязываются через «Изменить»: можно выбрать ' +
      "готовый документ из базы или создать новый с номером, названием и версией.</div></div>" +
      '<div class="card" style="display:grid;gap:10px"><div class="row"><h2 class="grow">Каталог КД/ТД</h2>' +
      '<input id="docman-q" class="input" style="max-width:280px" placeholder="Поиск по номеру или названию" value="' +
      App.esc(S.docManQuery) + '"><button class="btn" data-act="docman-search">Найти</button></div>' +
      '<div class="tablewrap man-table"><table><thead><tr><th>Номер</th><th>Название</th><th>Версия</th>' +
      "<th>Изменён</th><th>Хэш</th><th>Доп.</th><th>Действия</th></tr></thead><tbody>" +
      (rows.length ? rows.map(docRowHTML).join("") : '<tr><td colspan="7" class="empty">Ничего не найдено</td></tr>') +
      "</tbody></table></div></div>";
  }

  function roleOptions(selected) {
    return ["master", "worker"].map(function (r) {
      return '<option value="' + r + '"' + (r === selected ? " selected" : "") + ">" +
        (r === "master" ? "Мастер" : "Исполнитель") + "</option>";
    }).join("");
  }

  function userRowHTML(u) {
    if (S.editUser && S.editUser.id === u.id) {
      const e = S.editUser;
      return "<tr><td><input class=\"input\" id=\"ue-login-" + u.id + "\" value=\"" + App.esc(e.username) + "\"></td>" +
        "<td><input class=\"input\" id=\"ue-fio-" + u.id + "\" value=\"" + App.esc(e.fio) + "\"></td>" +
        "<td><input class=\"input\" id=\"ue-position-" + u.id + "\" value=\"" + App.esc(e.position || "") + "\"></td>" +
        '<td><select class="select" id="ue-role-' + u.id + '">' + roleOptions(e.role) + "</select></td>" +
        '<td class="row"><input type="password" class="input" id="ue-pass-' + u.id +
        '" minlength="5" placeholder="Новый пароль (от 5 символов)" style="width:190px">' +
        '<button class="btn sm primary" data-act="user-save" data-id="' + u.id + '">Сохранить</button>' +
        '<button class="btn sm" data-act="user-cancel">Отмена</button></td></tr>';
    }
    return "<tr><td><b>" + App.esc(u.username) + "</b></td><td>" + App.esc(u.fio) + "</td><td>" +
      App.esc(u.position || "—") + "</td><td>" + (u.role === "master" ? "Мастер" : "Исполнитель") + "</td>" +
      '<td class="row"><button class="btn sm" data-act="user-edit" data-id="' + u.id + '">Изменить</button>' +
      '<button class="btn sm danger" data-act="user-delete" data-id="' + u.id + '">Удалить</button></td></tr>';
  }

  function usersTabHTML() {
    return '<div class="card" style="display:grid;gap:12px"><h2>Новый пользователь</h2>' +
      '<div class="row"><div class="field grow"><label for="u-login">Логин</label><input id="u-login" class="input" placeholder="ivanov"></div>' +
      '<div class="field grow"><label for="u-pass">Пароль (от 5 символов)</label><input id="u-pass" type="password" class="input" minlength="5" placeholder="Пароль"></div>' +
      '<div class="field grow"><label for="u-fio">ФИО</label><input id="u-fio" class="input" placeholder="Иванов И.И."></div>' +
      '<div class="field grow"><label for="u-position">Должность</label><input id="u-position" class="input" placeholder="Слесарь"></div></div>' +
      '<div class="row"><div class="field" style="width:190px"><label for="u-role">Роль</label><select id="u-role" class="select">' +
      roleOptions("worker") + "</select></div>" +
      '<button class="btn primary" data-act="user-create" style="align-self:end">Создать</button></div></div>' +
      '<div class="card" style="display:grid;gap:10px"><h2>Пользователи</h2>' +
      '<div class="tablewrap man-table"><table><thead><tr><th>Логин</th><th>ФИО</th><th>Должность</th><th>Роль</th>' +
      "<th>Действия</th></tr></thead><tbody>" +
      S.users.map(userRowHTML).join("") + "</tbody></table></div></div>";
  }

  function suggestionsHTML() {
    if (!S.suggestions.length) return '<button type="button" class="btn" disabled>Ничего не найдено</button>';
    return S.suggestions.map(function (d) {
      return '<button type="button" data-act="select-doc" data-id="' + d.id + '"><b class="mono">' + App.esc(d.number) +
        "</b> · " + App.esc(d.name) + " · вер. " + App.esc(d.version) + "</button>";
    }).join("");
  }
  function renderSuggestions() {
    const box = document.getElementById("doclist");
    if (!box) return;
    box.innerHTML = suggestionsHTML();
    box.hidden = false;
  }
  async function loadDocs(q) {
    S.suggestions = await api.get("/api/documents?query=" + encodeURIComponent(q || ""));
  }

  function initDraft(t) {
    const ids = Array.isArray(t.assignee_ids) && t.assignee_ids.length
      ? t.assignee_ids.slice()
      : (t.assignees || []).map(function (a) { return a.user_id; });
    S.draft = {
      product: t.product || "", operation: t.operation || "",
      quantity: t.quantity == null ? "" : t.quantity,
      start_date: t.start_date || "", end_date: t.end_date || "",
      comment: t.comment || ""
    };
    S.picked = ids.filter(function (id) { return S.workers.some(function (w) { return w.id === id; }); });
    S.search = ""; S.suggestions = [];
    S.workerSearch = ""; S.workerOpen = false;
    S.extraDocQuery = ""; S.extraDocSuggestions = []; S.extraDocOpen = false;
    S.extraSelectedId = null;
  }
  function saveForm() {
    if (!S.draft) return;
    const product = val("f-product"), operation = val("f-operation"), qty = val("f-qty"),
      start = val("f-start"), end = val("f-end"), comment = val("f-comment");
    if (document.getElementById("f-product")) S.draft.product = product;
    if (document.getElementById("f-operation")) S.draft.operation = operation;
    if (document.getElementById("f-qty")) S.draft.quantity = qty === "" ? null : Number(qty);
    if (document.getElementById("f-start")) S.draft.start_date = start;
    if (document.getElementById("f-end")) S.draft.end_date = end;
    if (document.getElementById("f-comment")) S.draft.comment = comment;
  }
  function draftPayload() {
    return {
      product: S.draft.product, operation: S.draft.operation, quantity: S.draft.quantity,
      start_date: S.draft.start_date || null, end_date: S.draft.end_date || null,
      comment: S.draft.comment,
      shift_date: S.day || null, shift_no: S.shift, assignee_ids: S.picked.slice()
    };
  }

  async function load() {
    const suffix = S.day ? "?shift_date=" + encodeURIComponent(S.day) : "";
    const [tasks, workers, journal, docs, users] = await Promise.all([
      api.get("/api/tasks" + suffix), api.get("/api/workers"), api.get("/api/journal"),
      api.get("/api/documents?query="), api.get("/api/users")
    ]);
    S.tasks = tasks;
    S.workers = workers;
    S.journal = journal;
    S.docs = docs;
    S.users = users;
    S.problems = collectProblems();
  }

  function connectMaster() {
    if (stopWS) stopWS();
    stopWS = App.ws("/ws/master?token=" + encodeURIComponent(api.token), function (msg) {
      if (msg.type !== "update") return;
      const before = {};
      S.problems.forEach(function (p) { before[problemKey(p)] = true; });
      load().then(function () {
        const fresh = S.problems.filter(function (p) { return !before[problemKey(p)]; });
        fresh.slice(0, 3).forEach(function (p) {
          App.notify("Проблема от " + (p.executor_fio || "исполнителя"),
            (p.product || "Задание") + ": " + (p.reason || "без причины"));
        });
        if (fresh.length > 3) App.toast("И ещё " + (fresh.length - 3) + " сообщений о проблемах");
        if (msg.kind === "problem_updated") {
          App.notify("Исполнитель уточнил проблему",
            (msg.detail && msg.detail.reason) || "");
        }
        if (msg.kind === "deleted") App.toast("Задание удалено");
        else if (msg.kind === "closed") App.toast("Задание закрыто");
        else if (msg.kind === "reopened") App.toast("Задание открыто заново");
        else if (msg.kind === "problem_resolved") App.toast("Проблема разобрана");
        if (["tasks", "progress", "problems", "journal", "documents", "users"].indexOf(view()) >= 0) render();
        else if (!fresh.length) App.toast("Статусы заданий обновлены");
      }).catch(function () { /* ignore */ });
    });
  }

  async function ensureUser() {
    if (S.user) return true;
    if (!api.token) { location.replace("/"); return false; }
    try {
      S.user = await api.get("/api/me");
    } catch (e) {
      api.token = "";
      location.replace("/");
      return false;
    }
    if (S.user.must_change_password) {
      location.replace("/change-password");
      return false;
    }
    if (S.user.role !== "master") {
      location.replace(S.user.role === "worker" ? "/worker" : "/");
      return false;
    }
    connectMaster();
    return true;
  }

  async function render() {
    if (!(await ensureUser())) return;
    const v = view();
    try { await load(); } catch (err) {
      app.innerHTML = shell(v, "Ошибка", '<div class="card empty">' + App.esc(err.message) + "</div>");
      return;
    }
    if (v === "tasks") {
      app.innerHTML = shell(v, "Сменные задания", tasksHTML(),
        '<button class="btn primary" data-act="new-task">+ Новое задание</button>');
    } else if (v === "task") {
      const t = findTask();
      if (!t) { go("tasks"); return; }
      app.innerHTML = shell(v, "Карточка задания", taskHTML(t));
      renderSuggestions();
      renderWorkerSuggestions();
    } else if (v === "send") {
      const t = findTask();
      if (!t) { go("tasks"); return; }
      app.innerHTML = shell(v, "Вывод на монитор",
        '<div class="crumbs"><button data-go="tasks">Задания</button> / <button data-go="task">Карточка задания</button> / Вывод на монитор</div>' +
        sendHTML(t));
      renderWorkerSuggestions();
    } else if (v === "progress") {
      app.innerHTML = shell(v, "Ход выполнения",
        '<div class="crumbs"><button data-go="tasks">Задания</button> / Ход выполнения</div>' + progressHTML(),
        '<button class="btn" data-go="tasks">К заданиям</button>');
    } else if (v === "problems") {
      app.innerHTML = shell(v, "Сообщения о проблемах", problemsHTML(),
        S.problems.length ? '<button class="btn" data-go="tasks">К заданиям</button>' : "");
    } else if (v === "journal") {
      app.innerHTML = shell(v, "Журнал выдачи", journalHTML());
    } else if (v === "documents") {
      app.innerHTML = shell(v, "Документы КД/ТД", docsTabHTML());
      renderExtraSuggestions();
    } else if (v === "users") {
      app.innerHTML = shell(v, "Пользователи", usersTabHTML());
    } else {
      go("tasks");
    }
  }

  async function onClick(e) {
    const nav = e.target.closest("[data-go]");
    if (nav && nav.tagName !== "A") { go(nav.dataset.go); return; }
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act, id = el.dataset.id ? Number(el.dataset.id) : null;
    try {
      if (act === "logout") {
        api.token = ""; location.replace("/"); return;
      } else if (act === "new-task") {
        const created = await api.post("/api/tasks", {
          shift_date: S.day || null, shift_no: S.shift, product: "", operation: "", quantity: null,
          assignee_ids: []
        });
        S.currentId = created.id; initDraft(created); go("task");
      } else if (act === "open-task") {
        const t = S.tasks.find(function (x) { return x.id === id; });
        if (t) { S.currentId = id; initDraft(t); go("task"); }
      } else if (act === "filter") {
        S.filter = el.dataset.f; render();
      } else if (act === "save") {
        saveForm();
        const updated = await api.patch("/api/tasks/" + S.currentId, draftPayload());
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        initDraft(updated); App.toast("Задание сохранено. Исполнитель его пока не видит."); render();
      } else if (act === "delete-task") {
        const current = findTask();
        const issued = current && current.status !== "new";
        const question = issued
          ? "Удалить выданное задание? Документы, состояния исполнителей и записи журнала будут удалены без возможности восстановления."
          : "Удалить черновик задания?";
        if (!confirm(question)) return;
        await api.del("/api/tasks/" + S.currentId);
        S.currentId = null; go("tasks"); App.toast(issued ? "Задание удалено" : "Черновик удалён");
      } else if (act === "close-task") {
        const updated = await api.post("/api/tasks/" + S.currentId + "/close", {});
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        App.toast("Задание закрыто"); render();
      } else if (act === "reopen-task") {
        const updated = await api.post("/api/tasks/" + S.currentId + "/reopen", {});
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        App.toast("Задание открыто заново"); render();
      } else if (act === "resolve") {
        const taskId = Number(el.dataset.task);
        const replyBox = document.getElementById("preply-" + id);
        const updated = await api.post(
          "/api/tasks/" + taskId + "/assignees/" + id + "/resolve",
          { action: el.dataset.a, reply: replyBox ? replyBox.value : "" }
        );
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        S.problems = collectProblems();
        App.toast(el.dataset.a === "return" ? "Задание возвращено исполнителю" : "Выполнение подтверждено");
        render();
      } else if (act === "notify-enable") {
        App.askNotifications();
      } else if (act === "to-send") {
        saveForm();
        const updated = await api.patch("/api/tasks/" + S.currentId, draftPayload());
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        initDraft(updated); go("send");
      } else if (act === "pick-worker" || act === "toggle-worker") {
        const fromSearch = !!el.closest(".worker-search");
        saveForm();
        const k = S.picked.indexOf(id);
        if (k > -1) S.picked.splice(k, 1); else S.picked.push(id);
        const updated = await api.patch("/api/tasks/" + S.currentId, draftPayload());
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        if (fromSearch) S.workerOpen = true;
        render();
      } else if (act === "send") {
        const updated = await api.post("/api/tasks/" + S.currentId + "/issue", { user_ids: S.picked.slice() });
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        initDraft(updated); render();
        App.toast("Задание отправлено — мониторы уже получили его");
      } else if (act === "rm-doc") {
        const updated = await api.del("/api/tasks/" + S.currentId + "/documents/" + id);
        S.tasks = S.tasks.map(function (t) { return t.id === updated.id ? updated : t; });
        render(); App.toast("Документ отвязан");
      } else if (act === "select-doc") {
        const t = findTask();
        if (!t) return;
        const updated = await api.post("/api/tasks/" + t.id + "/documents", { document_id: id });
        S.tasks = S.tasks.map(function (x) { return x.id === updated.id ? updated : x; });
        initDraft(updated); render(); App.toast("Документ привязан");
      } else if (act === "docman-search") {
        S.docManQuery = val("docman-q"); render();
      } else if (act === "doc-upload") {
        const fileEl = document.getElementById("up-file");
        if (!fileEl || !fileEl.files.length) throw new Error("Выберите PDF-файл");
        const fd = new FormData();
        fd.append("number", val("up-number"));
        fd.append("name", val("up-name"));
        fd.append("version", val("up-version"));
        fd.append("file", fileEl.files[0]);
        await api.form("/api/documents", "POST", fd);
        await load(); render(); App.toast("Документ загружен");
      } else if (act === "doc-edit") {
        const d = S.docs.find(function (x) { return x.id === id; });
        if (d) {
          S.editDocId = id; S.editDoc = Object.assign({}, d);
          S.extraDocQuery = ""; S.extraDocSuggestions = []; S.extraDocOpen = false;
          S.extraSelectedId = null;
          render();
        }
      } else if (act === "doc-cancel") {
        S.editDocId = null; S.editDoc = null;
        S.extraDocOpen = false; S.extraSelectedId = null; render();
      } else if (act === "doc-save") {
        await api.patch("/api/documents/" + id, {
          number: val("de-number-" + id), name: val("de-name-" + id),
          version: val("de-version-" + id)
        });
        const fileEl = document.getElementById("de-file-" + id);
        if (fileEl && fileEl.files.length) {
          const fd = new FormData();
          fd.append("file", fileEl.files[0]);
          await api.form("/api/documents/" + id + "/file", "PUT", fd);
        }
        S.editDocId = null; S.editDoc = null; S.extraDocOpen = false; S.extraSelectedId = null;
        await load(); render(); App.toast("Документ обновлён");
      } else if (act === "doc-delete") {
        if (!confirm("Удалить документ из каталога?")) return;
        await api.del("/api/documents/" + id);
        if (S.editDocId === id) { S.editDocId = null; S.editDoc = null; }
        await load(); render(); App.toast("Документ удалён");
      } else if (act === "extra-pick-doc") {
        S.extraSelectedId = id;
        render();
      } else if (act === "extra-link") {
        if (!S.extraSelectedId) throw new Error("Выберите документ из базы");
        await api.post("/api/documents/" + id + "/extras/link", {
          document_id: S.extraSelectedId
        });
        S.extraSelectedId = null;
        await load();
        const updated = S.docs.find(function (x) { return x.id === id; });
        if (updated) S.editDoc = Object.assign({}, updated);
        S.extraDocOpen = false;
        render(); App.toast("Документ привязан как дополнительный");
      } else if (act === "extra-create") {
        const fileEl = document.getElementById("ex-file-" + id);
        if (!fileEl || !fileEl.files.length) throw new Error("Выберите PDF-файл");
        const fd = new FormData();
        fd.append("number", val("ex-num-" + id));
        fd.append("name", val("ex-name-" + id));
        fd.append("version", val("ex-ver-" + id));
        fd.append("file", fileEl.files[0]);
        await api.form("/api/documents/" + id + "/extras", "POST", fd);
        await load();
        const updated = S.docs.find(function (x) { return x.id === id; });
        if (updated) S.editDoc = Object.assign({}, updated);
        S.extraSelectedId = null;
        render(); App.toast("Документ добавлен в базу и привязан");
      } else if (act === "extra-remove") {
        const extraId = Number(el.dataset.extra);
        await api.del("/api/documents/" + id + "/extras/" + extraId);
        await load();
        const updated = S.docs.find(function (x) { return x.id === id; });
        if (updated) S.editDoc = Object.assign({}, updated);
        render(); App.toast("Ссылка удалена: документ остался в каталоге");
      } else if (act === "user-create") {
        if (val("u-pass").length < 5) throw new Error("Пароль — не менее 5 символов");
        await api.post("/api/users", {
          username: val("u-login"), password: val("u-pass"), fio: val("u-fio"),
          position: val("u-position") || null, role: val("u-role")
        });
        await load(); render(); App.toast("Пользователь создан");
      } else if (act === "user-edit") {
        const u = S.users.find(function (x) { return x.id === id; });
        if (u) { S.editUserId = id; S.editUser = Object.assign({}, u); render(); }
      } else if (act === "user-cancel") {
        S.editUserId = null; S.editUser = null; render();
      } else if (act === "user-save") {
        const nextPassword = val("ue-pass-" + id);
        if (nextPassword && nextPassword.length < 5) throw new Error("Пароль — не менее 5 символов");
        await api.patch("/api/users/" + id, {
          username: val("ue-login-" + id), fio: val("ue-fio-" + id),
          position: val("ue-position-" + id) || null,
          role: val("ue-role-" + id),
          password: nextPassword || undefined
        });
        S.editUserId = null; S.editUser = null;
        await load(); render(); App.toast("Пользователь обновлён");
      } else if (act === "user-delete") {
        if (!confirm("Удалить пользователя?")) return;
        await api.del("/api/users/" + id);
        if (S.editUserId === id) { S.editUserId = null; S.editUser = null; }
        await load(); render(); App.toast("Пользователь удалён");
      }
    } catch (err) {
      App.toast(err.message);
    }
  }

  async function onInput(e) {
    if (e.target.id === "docq") {
      S.search = e.target.value;
      clearTimeout(onInput.docT);
      onInput.docT = setTimeout(async function () {
        try { await loadDocs(S.search); renderSuggestions(); }
        catch (err) { App.toast(err.message); }
      }, 150);
    }
    if (e.target.id === "workerq") {
      S.workerSearch = e.target.value;
      renderWorkerSuggestions();
    }
    if (e.target.id === "extraq") {
      S.extraDocQuery = e.target.value;
      clearTimeout(onInput.extraT);
      onInput.extraT = setTimeout(async function () {
        try { await loadExtraDocs(S.extraDocQuery); renderExtraSuggestions(); }
        catch (err) { App.toast(err.message); }
      }, 150);
    }
    if (e.target.id === "day") {
      S.day = e.target.value;
      try { await load(); render(); } catch (err) { App.toast(err.message); }
    }
  }

  function onChange(e) {
    if (e.target.id === "shift") { S.shift = Number(e.target.value); render(); }
  }

  document.addEventListener("click", onClick);
  document.addEventListener("input", onInput);
  document.addEventListener("change", onChange);
  document.addEventListener("focusin", async function (e) {
    if (e.target.id === "docq") {
      S.search = e.target.value || "";
      try { await loadDocs(S.search); renderSuggestions(); }
      catch (err) { App.toast(err.message); }
    } else if (e.target.id === "workerq") {
      S.workerOpen = true;
      renderWorkerSuggestions();
    } else if (e.target.id === "extraq") {
      S.extraDocOpen = true;
      S.extraDocQuery = e.target.value || "";
      try { await loadExtraDocs(S.extraDocQuery); renderExtraSuggestions(); }
      catch (err) { App.toast(err.message); }
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && e.target.id === "docman-q") {
      e.preventDefault(); S.docManQuery = e.target.value; render();
    }
  });
  document.addEventListener("click", function (e) {
    if (!e.target.closest(".search")) {
      const box = document.getElementById("doclist");
      if (box) box.hidden = true;
    }
    if (!e.target.closest(".worker-search")) {
      const box = document.getElementById("workerlist");
      if (box) box.hidden = true;
      S.workerOpen = false;
    }
    if (!e.target.closest(".extra-search")) {
      const box = document.getElementById("extralist");
      if (box) box.hidden = true;
      S.extraDocOpen = false;
    }
  });
  window.addEventListener("hashchange", render);

  render();
})();
