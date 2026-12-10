(function () {
  "use strict";

  const api = new App.Api("dm_token", true);
  const app = document.getElementById("app");

  function html(user) {
    return '<div class="login"><div class="card">' +
      '<div class="muted">Первый вход в систему</div>' +
      "<h1>Смена пароля</h1>" +
      '<div class="banner"><span>Вы вошли с временным паролем <b class="mono">admin</b>. ' +
      "Доступ к интерфейсу откроется после установки нового пароля.</span></div>" +
      '<div class="muted">Пользователь: <b>' + App.esc(user ? user.username : "") + "</b></div>" +
      '<div class="field"><label for="cp-current">Текущий пароль</label>' +
      '<input id="cp-current" class="input" type="password" autocomplete="current-password"></div>' +
      '<div class="field"><label for="cp-new">Новый пароль (не менее 5 символов)</label>' +
      '<input id="cp-new" class="input" type="password" autocomplete="new-password"></div>' +
      '<div class="field"><label for="cp-confirm">Повторите новый пароль</label>' +
      '<input id="cp-confirm" class="input" type="password" autocomplete="new-password"></div>' +
      '<button class="btn primary big" style="min-height:56px;font-size:18px" data-act="save">' +
      "Сохранить пароль</button>" +
      '<button class="btn" data-act="logout" style="margin-top:8px">Выйти</button>' +
      '<div class="err" id="cperr"></div></div></div>';
  }

  function go(role) {
    location.replace(role === "master" ? "/master" : "/worker");
  }

  async function submit() {
    const current = (document.getElementById("cp-current") || {}).value || "";
    const next = (document.getElementById("cp-new") || {}).value || "";
    const confirm = (document.getElementById("cp-confirm") || {}).value || "";
    const box = document.getElementById("cperr");
    if (box) box.textContent = "";
    if (next.length < 5) {
      if (box) box.textContent = "Новый пароль — не менее 5 символов";
      return;
    }
    if (next !== confirm) {
      if (box) box.textContent = "Пароли не совпадают";
      return;
    }
    try {
      const res = await api.post("/api/me/password", {
        current_password: current,
        new_password: next
      });
      App.toast("Пароль сохранён");
      go(res.user.role);
    } catch (err) {
      if (box) box.textContent = err.message;
    }
  }

  document.addEventListener("click", function (e) {
    if (e.target.closest('[data-act="save"]')) submit();
    if (e.target.closest('[data-act="logout"]')) {
      api.token = "";
      location.replace("/");
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && /^cp-(current|new|confirm)$/.test(e.target.id)) submit();
  });

  if (!api.token) {
    location.replace("/");
  } else {
    api.get("/api/me").then(function (user) {
      if (!user.must_change_password) go(user.role);
      else app.innerHTML = html(user);
    }).catch(function () {
      api.token = "";
      location.replace("/");
    });
  }
})();
