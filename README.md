**Цифровой мастер участка — MVP**  
Рабочее место мастера и монитор исполнителя: сменные задания, привязка КД/ТД,  
   
 явная отправка выбранным исполнителям, отслеживание выполнения и журнал событий.  
Стек: FastAPI + SQLite + WebSocket. Развёртывание через Docker Compose, порт 8080.  
**Запуск**  
```  
docker compose up --build -d  
   
```  
Адреса:  
- `http://<ip-сервера>:8080/` — единая страница входа;  
- `http://<ip-сервера>:8080/change-password` — смена стартового пароля (после входа);  
- `http://<ip-сервера>:8080/master` — интерфейс мастера (после входа);  
- `http://<ip-сервера>:8080/worker` — монитор исполнителя (после входа).  
**Первый запуск и сброс**  
При первом запуске создаются: 8 демо-документов и 3 демо доп. документа, которые  
   
 тоже являются записями каталога, и учётная запись `admin`. Пользователей-  
   
 исполнителей, заданий и рабочих мест нет. База и файлы находятся в монтируемом  
   
 каталоге `data/` и сохраняются между перезапусками.  
Полный сброс (удаляются все пользователи, задания и загруженные PDF):  
```  
docker compose down  
 Remove-Item D:\accel\mvp\data\app.db -Force  
 Remove-Item D:\accel\mvp\data\docs\issued -Recurse -Force  
 Remove-Item D:\accel\mvp\data\docs\uploads -Recurse -Force  
 Remove-Item D:\accel\mvp\data\docs\extras -Recurse -Force  
 docker compose up -d  
   
```  
**Структура**  
- `app/main.py` — REST API, WebSocket, раздача интерфейса.  
- `app/db.py` — схема SQLite, миграции, демо-документы и удаление старых демо-пользователей.  
- `app/auth.py` — PBKDF2-хэши паролей и подпись токена.  
- `app/pdfgen.py` — генерация PDF-заглушек.  
- `static/login.html`, `static/js/login.js` — единый вход.  
- `static/change_password.html`, `static/js/change_password.js` — обязательная смена пароля.  
- `static/index.html`, `static/js/master.js` — интерфейс мастера.  
- `static/worker.html`, `static/js/worker.js` — киоск исполнителя.  
- `static/js/common.js`, `static/css/app.css` — общие хелперы и стили.  
