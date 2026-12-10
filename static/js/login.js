(function () {
  "use strict";

  const api = new App.Api("dm_token", true);
  const app = document.getElementById("app");

  function html() {
    return '<div class="login"><div class="card">' +
      '<div class="muted">Внутренняя система участка</div>' +
      '<h1>Цифровой мастер</h1>' +
      '<div class="muted">Единый вход. После входа откроется ваш экран.</div>' +
      '<div class="field"><label for="login-user">Логин</label>' +
      '<input id="login-user" class="input" autocomplete="username" placeholder="Логин"></div>' +
      '<div class="field"><label for="login-pass">Пароль</label>' +
      '<input id="login-pass" class="input" type="password" autocomplete="current-password" placeholder="Пароль"></div>' +
      '<button class="btn primary big" style="min-height:56px;font-size:18px" data-act="login">Войти</button>' +
      '<div class="hintline">Демо-вход мастера: <b>admin / admin</b>. ' +
      "При первом входе потребуется сменить пароль.</div>" +
      '<div class="err" id="loginerr"></div></div></div>';
  }

  function go(role) {
    location.replace(role === "master" ? "/master" : "/worker");
  }
  function afterLogin(user) {
    if (user.must_change_password) location.replace("/change-password");
    else go(user.role);
  }

  async function submit() {
    const username = ((document.getElementById("login-user") || {}).value || "").trim();
    const password = (document.getElementById("login-pass") || {}).value || "";
    const box = document.getElementById("loginerr");
    if (box) box.textContent = "";
    if (!username || !password) {
      if (box) box.textContent = "Введите логин и пароль";
      return;
    }
    try {
      const res = await api.post("/api/login", { username: username, password: password });
      api.token = res.token;
      afterLogin(res.user);
    } catch (err) {
      if (box) box.textContent = err.message;
    }
  }

  document.addEventListener("click", function (e) {
    if (e.target.closest('[data-act="login"]')) submit();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && /^(login-user|login-pass)$/.test(e.target.id)) submit();
  });

  if (api.token) {
    api.get("/api/me").then(function (u) { afterLogin(u); })
      .catch(function () { api.token = ""; app.innerHTML = html(); });
  } else {
    app.innerHTML = html();
  }
})();
