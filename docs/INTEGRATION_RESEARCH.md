# Tinder Agent — исследование рисков интеграции

> **Статус: архив.** Это исследование привело к решению отказаться от автоматизации Tinder
> (см. `docs/ARCHITECTURE.md` v3.1). Документ сохранён как обоснование решения; в текущей
> архитектуре его рекомендации (мост уведомлений и т. п.) не используются.

> Дата: 2026-12-21. Документ отвечает на вопрос, насколько реален риск блокировки
> при разных способах интеграции и есть ли способ, который его заметно снижает.
> Сразу оговорка: вероятность бана в процентах не оценивается, потому что данных для этого нет.

---

## 0. Главное

1. **В Tinder Web есть детектор автоматизации и AI-агентов, и он уже стоит в продакшене.** В JavaScript-бандле tinder.com от 2026-12-21 есть модуль (версия правил 26). Он проверяет, управляется ли браузер автоматически: `navigator.webdriver`, Headless Chrome, следы известных AI-агентов в странице и другие признаки.
   - Вердикт уходит в заголовке `X-Agent-Signals` **с каждым запросом с токеном сессии**, то есть и при простом чтении сообщений.
   - При включённом серверном флаге страница принудительно разлогинивает пользователя с текстом *«Automated tools aren't allowed… Continued use may result in losing access to your account»*.
   - Это прямое свидетельство (уверенность высокая). Неизвестно одно: какие серверные флаги сейчас включены и как сервер оценивает полученные сигналы.
2. **Playwright по умолчанию сам сообщает о себе:** `navigator.webdriver = true` — первое правило детектора. Убирать этот признак значит обходить защиту, а это мы исключили. Значит, **архитектура v2 (Playwright + persistent context) выдаёт себя как автоматизацию в каждом запросе, даже когда только читает сообщения.**
3. **Браузерное расширение не выставляет `webdriver`, но детектор создан именно против этого класса инструментов.** В списке на блокировку уже есть AI-расширения: Claude in Chrome, расширение ChatGPT, Comet и другие. Правила активно обновляются. Если расширение работает только потому, что его ещё не внесли в список, это гонка с защитой. Строить на этом проект я не рекомендую.
4. **Про ваш случай (мало сообщений, каждый ответ подтверждает человек) реальных данных нет: ни подтверждённых банов, ни подтверждённой безопасности.** Свидетельства есть для массовых свайпов, прямых запросов к API и массовых рассылок. Почти всё — единичные рассказы пользователей 2016–2021 годов. После заявления Match Group в ноябре 2026 прошло всего около шести недель.
5. **Бан фактически означает потерю Tinder, а возможно, и других приложений Match Group.**
   - Бан привязан к телефону, email, IP и, главное, к **биометрическому шаблону лица** (Face Check сравнивает лица между аккаунтами).
   - Апелляцию можно подать один раз.
   - По правилам Match Group вправе распространить бан за спам на свои другие приложения.
6. **Нашёлся принципиально другой путь — уведомления на телефоне.**
   - Android-приложение-компаньон через `NotificationListenerService` читает push-уведомления Tinder и пересылает их агенту.
   - Отправка возможна через стандартное действие «Ответить» в уведомлении, как ответ со смарт-часов, **если Tinder его предоставляет**. Это пока не проверено.
   - Ни к веб-клиенту, ни к серверам Tinder этот путь не обращается и ничего не обходит.
   - Цена: нет полной истории диалога и анкеты, только то, что приходит в уведомлениях.

**Рекомендация (подробно в п. 7):** отказаться от автоматизации Tinder Web, и через Playwright, и через расширение, и перейти на **мост уведомлений на телефоне**. Решение принимается после 10-минутной проверки на реальном телефоне: есть ли в уведомлениях Tinder текст сообщения и кнопка «Ответить». **Главный вопрос — какой у вас телефон, Android или iPhone.**

---

## 1. Методология и ограничения

- Четыре параллельных направления: реальные случаи блокировок, механизмы детекции, последствия бана, альтернативные каналы.
- **Reddit был недоступен** для инструментов исследования (заблокированы и поиск, и загрузка страниц). Это главный пробел: самый большой массив рассказов пользователей не изучен. Справку Tinder удалось прочитать через публичный Zendesk API. Справка Hinge, BlackHatWorld и часть отзывов в Chrome Web Store вернули ошибку 403.
- **Анализ клиентского кода** проведён по одной сборке tinder.com от 2026-12-21. Код показывает, что механизм существует и подключён. Включён ли он для конкретного аккаунта, по коду не видно: это решают серверные флаги.
- Метки уверенности:
  - **[ПОДТВЕРЖДЕНО]** — официальный источник или код клиента;
  - **[ПРЕССА]** — профильные СМИ;
  - **[НЕСКОЛЬКО]** — несколько независимых рассказов;
  - **[ЕДИНИЧНО]** — один рассказ;
  - **[ПРЕДПОЛОЖЕНИЕ]** — вывод без прямого подтверждения.
- Способы обхода защит не исследовались и не описываются.

---

## 2. Реальные случаи блокировок

### 2.1. По категориям

| Категория | Что найдено | Период | Итог | Уверенность |
|---|---|---|---|---|
| **(a) Массовый свайпинг** | pynder #119 (около 2500 лайков за 30 минут, временный «soft ban» на 12–24 часа); TinderBotz #24 (Selenium, капчи Arkose, затем бан; автор подозревает бан по устройству); dhrubesh/Tinder #12 (скрипт в консоли, подозрение на shadowban); отзывы на расширения Cupido, Swiperino, T-SWINDLER («аккаунт сбросили», повторная аутентификация, 2026); BlackHatWorld («бот банят через 6–7 часов») | 2016–2026 | Ограничения случаются: soft ban, капча, shadowban, бан | **Средняя**, что бывает. **Низкая** по частоте и срокам |
| **(b) Прямые запросы к API** | fbessez/Tinder #5 (`403 error=banned`, 2017); pynder #174 (бан примерно через 2 недели); fbessez #94 (бан за ночь, 2020–2021); magic-match #1 (2026, 401 — вероятно, устаревший клиент, не бан) | 2017–2026 | Баны 2017–2021, часто у новых аккаунтов, что само по себе фактор риска | **Средняя** для 2016–2021, **низкая** для сегодня |
| **(c) Массовые рассылки** | Сторонники Сандерса, 2016 (ручная агитация 50–100 сообщений в день, бан по жалобам, Fortune/Reuters); Futurism, 2020 (бот, около 200 диалогов одновременно, «меня забанили»); Hinge, 2024 (одинаковый опенер сотням людей, перманентный бан, апелляция отклонена) | 2016–2024 | Ограничения часто идут от **жалоб пользователей** и спам-фильтров | **Средняя–высокая** |
| **(d) Умеренная автоматизация переписки** | **Ни одного подтверждённого бана.** Обратные примеры, без проверенной истории: Жадан (GPT-бот на Selenium в Tinder Web, около 5000 мэтчей, около 1,5 года, бан в публикациях не упоминается); Humanity Protocol (2026, 4 профиля, TinderGPT, 2 месяца, бан не упоминается); Hinge-агент Махира Шармы (12.12.2026, 48 часов, бана нет). AI-расширения для ответов почти без отзывов | 2022–2026 | **Данных нет ни в ту, ни в другую сторону** | **Низкая** |

### 2.2. Контекст ноября–декабря 2026
- **4 ноября 2026**, NYT, CEO Match Group Спенсер Раскофф: введены *«guardrails meant to prevent the use of AI agents»*, причём *«not even if they are representing real people»*. [ПРЕССА]
- **5 декабря 2026**, представитель Match Group для Business Insider: *«We don't allow external AI agents to act on our users' behalf»*. Это касается Tinder, Hinge, Match и OkCupid. [ПРЕССА]
- **Волны банов после заявления не найдено**, но прошло около шести недель.
- Справка Hinge «Note on Third-Party Automated Tools» (создана в марте 2026, обновлена 10.12.2026): за использование автоматизации аккаунт *«may be banned»*, за её создание и распространение — *«will be banned»*. [ПОДТВЕРЖДЕНО, по выдержкам из поиска] У Tinder аналогичной справки нет, есть только Terms.

### 2.3. Выводы
- **Сам по себе человек, подтверждающий каждый ответ, не делает использование законным.** Формулировка «not even if representing real people» прямо не делает для этого исключений.
- **Ни один найденный случай не подходит под ваш сценарий.** Экстраполировать с массовых свайпов и рассылок некорректно, а безопасность из отсутствия жалоб тоже не следует.
- Детектор из п. 3 появился недавно. Старые истории успеха, вроде бота Жадана в 2022–2023, о сегодняшней ситуации ничего не говорят.

---

## 3. Механизмы детекции

### 3.1. Подтверждено кодом клиента tinder.com (2026-12-21)

| Механизм | Что делает | Где срабатывает |
|---|---|---|
| **Детектор агентов и автоматизации** (отдельный chunk, версия правил 26) | Проверки группируются в профили, вердикт — `likelyAgent`, плюс подозреваемые агенты и сработавшие правила. Страница наблюдается постоянно, так что появившиеся позже оверлеи агентов тоже заметит | Вердикт в `X-Agent-Signals` **на каждом запросе с токеном**, а также при auth, challenge и onboarding. Флаг сбора — `integrity.agent_signals_enabled` |
| ↳ Профили **с блокировкой** | Claude in Chrome, браузеры Anthropic (Claude-Agent в User-Agent), расширение и встроенный браузер ChatGPT, Perplexity Comet, Opera Neon, Browserbase, Manus, Grok, Cursor Cloud и другие | При `integrity.agent_signal_block` и вердикте `likelyAgent` — **принудительный выход** с текстом «Automated tools aren't allowed» |
| ↳ Профили **без блокировки на клиенте** | `webdriver` (*«as Playwright, Puppeteer and Selenium set it by default»*), `headless_chrome`, `genspark` | Отправляются на сервер; что сервер с ними делает, неизвестно |
| ↳ Категории проверок | `navigator.webdriver`, Headless в User-Agent и client hints, программный рендеринг и несогласованный GPU, «облачный» профиль CPU и памяти, шрифты не от заявленной ОС, отсутствие микрофона и камеры, запрещённые уведомления, геометрия окна, следы конкретных агентов в DOM | — |
| **Проверка автоматизации при старте** (более старая) | Атрибуты Selenium и WebDriver, `$cdc_` от chromedriver, Headless в User-Agent, пустой `navigator.languages`, следы PhantomJS и Nightmare | Аналитическое событие «App Starts» |
| **Fingerprint «csh v1»** | Часовой пояс, локаль, экран, количество ядер, память, шрифты, хэши canvas, emoji и текста, WebGL, отдельный раздел «headless» | `X-Client-Session` и `X-Client-Trace`, флаг `integrity.csh_v1_enabled` |
| **Заголовки каждого запроса** | `persistent-device-id`, версия приложения, таймеры сессии и т.п. | Всегда |
| **CAPTCHA** | Отдельный endpoint Arkose `tinder-api.arkoselabs.com`, ключи для onboarding и для апелляций; капчу при входе включает сервер; настроен и reCAPTCHA | Вход, регистрация, апелляции |
| **Состояния принуждения** | `/verify-device` (*«войдите через приложение на Android или iOS»*), селфи, проверка ID, «under review», suspended, несколько уровней бана, FaceTec | По решению сервера |
| **Rate limit** | Код 42901, `Retry-After` | Пороги не опубликованы |

### 3.2. Подтверждено официально
- Tinder использует «automated checkpoints like a captcha, photo or age verification» и автоматическое принятие решений, *«for example, removing bots»*, вплоть до suspension и закрытия аккаунта. [ПОДТВЕРЖДЕНО]
- **Photo Check:** при *«unusual activity»*, обнаруженной автоматикой или модератором, Tinder требует видеоселфи. [ПОДТВЕРЖДЕНО]
- **Face Check** обязателен для новых пользователей: Калифорния с 30.06.2025, США с октября 2025, а также Великобритания, Австралия, Бразилия. Шаблон лица сравнивается с другими аккаунтами. [ПОДТВЕРЖДЕНО]
- **Машинное обучение против спама:** около 5 млн спам- и бот-аккаунтов за I квартал 2023; в Австралии 660 тыс. банов за 2024/25. На AI Engineer World's Fair 2024 Tinder рассказывал о дообученных LLM, которые классифицируют нарушения в **тексте сообщений**. [ПОДТВЕРЖДЕНО / ПРЕССА]
- В Appeal Center есть метка «Reviewed by: Automated System»: часть банов выносится без участия человека. [ПОДТВЕРЖДЕНО]

### 3.3. Неизвестно
- Значения серверных флагов (`agent_signals_enabled`, `agent_signal_block`, `csh_v1_enabled`) для конкретных аккаунтов.
- Как сервер оценивает `X-Agent-Signals` и наказывает ли за сработавший `webdriver`.
- Поведенческие проверки на сервере (тайминги, ритм действий).
- Пороги частоты запросов и что вызывает проверку устройства.
- Публичных материалов Tinder Engineering о детекции ботов не найдено.

### 3.4. Что это значит
- **Детекция встроена в клиент, а не только в «подозрительные действия».** Даже полностью пассивное чтение из браузера под автоматизацией отправляет сигнал с каждым запросом.
- **Защита ориентирована на AI-агентов** и обновляется: версия правил 26, в списках продукты конца 2026 года.
- **Классификаторы текста работают при любом способе интеграции.** Это отдельная от транспорта поверхность риска.

---

## 4. Сравнение архитектур

Шкала относительная и качественная: **очень низкий → низкий → средний → высокий → очень высокий**. Это **не вероятности**.

| # | Подход | Контакт с Tinder | Сам выдаёт себя? | Попадает под известный детектор? | Авто-получение | Авто-отправка | Относительный риск | Уверенность |
|---|---|---|---|---|---|---|---|---|
| 1 | Прямые вызовы приватного API | Сервер напрямую | Да: нет ожидаемых заголовков и fingerprint | Сервер видит несоответствие | ✅ | ✅ | **Очень высокий** | Средняя |
| 2 | **Playwright + persistent Chrome** (чтение и отправка, как в v2) | Клиент tinder.com | **Да: `webdriver` в каждом запросе**, плюс проверка при старте | Да, профиль `webdriver` (сейчас без блокировки на клиенте) | ✅ | ✅ | **Высокий** | Средняя–высокая (механизм подтверждён, реакция сервера нет) |
| 3 | Playwright, только **пассивное получение сетевых событий** | То же | **Да, точно так же**: сигнал идёт в запросах, которые делает сама страница | Да | ✅ | ❌ | **Высокий**, минус поведенческие риски отправки | Средняя |
| 4 | Playwright, **чтение через DOM** | То же | Да; способ чтения на детекцию не влияет | Да | ✅ | ❌ | Как п. 3 | Средняя |
| 5 | **Браузерное расширение** в обычном Chrome (чтение и отправка) | Клиент tinder.com | `webdriver` нет. Но расширение вмешивается в страницу (DOM, fetch), а детектор следит за страницей именно ради такого | Этот класс инструментов — цель детектора, правила пополняются | ✅ | ✅ | **Средний, неизвестен и, вероятно, растёт** | Низкая |
| 6 | Расширение, только чтение | То же | То же | То же | ✅ | ❌ | Средний / неизвестен | Низкая |
| 7 | **Desktop-уведомления tinder.com**, читаемые на уровне ОС | Обычная сессия в обычном браузере, ничего не внедрено | Нет | Нет | ✅ (если в уведомлении есть текст) | ❌ | **Низкий** | Низкая (содержание уведомлений неизвестно) |
| 8 | **Push-уведомления на Android** (`NotificationListenerService`), только чтение | **Никакого**: читается уведомление ОС | Нет | Нет | ✅ | ❌ | **Очень низкий** | Средняя (неизвестно, видит ли Tinder список слушателей уведомлений) |
| 9 | **Android-уведомление + действие «Ответить»** (RemoteInput) | Сообщение отправляет само приложение Tinder через свой механизм ответа | Нет; по сути как ответ со смарт-часов или из Phone Link | Нет | ✅ | ✅ (**если есть кнопка Reply**) | **Низкий** | Низкая–средняя |
| 10 | iPhone: Bluetooth-сервис уведомлений (ANCS) на Linux-машине | Никакого | Нет | Нет | ✅ (только когда телефон рядом с машиной) | ❌ | **Очень низкий** | Средняя |
| 11 | iPhone: автоматизация Shortcuts «When I receive a notification» (iOS 27) | Никакого | Нет | Нет | ✅ (есть жалобы на пропуски) | ❌ | **Очень низкий** | Низкая–средняя |
| 12 | Email-уведомления | Никакого | Нет | Нет | ❓ (текст, скорее всего, не приходит) | ❌ | Очень низкий | Низкая |
| 13 | Android Accessibility Service, управляющий приложением Tinder | Управляет приложением | Включённые службы специальных возможностей приложение может узнать через публичный API | Неизвестно | ✅ | ✅ | **Средний** | Низкая |

**Ваши два сценария из задания:**
- **Автоматическое получение и ручная отправка.**
  - Через браузер (п. 3, 4, 6) риск почти такой же, как с отправкой: сигналы детектора идут и при чтении.
  - Через уведомления (п. 8, 10, 11) риск очень низкий.
  - Существенно снижает риск не отказ от отправки, а **уход из браузера**.
- **Автоматическое получение и отправка после подтверждения.**
  - Минимальный риск — у п. 9: Android, уведомление и кнопка «Ответить».
  - Браузерные варианты (п. 2, 5) — высокий или неизвестный риск.

**Что важно для п. 8–9.** Мост уведомлений не обходит ни одной защиты: не подменяет признаки, ничего не скрывает и не внедряет в Tinder. Он использует штатный механизм ОС, который приложение само предоставляет: содержимое уведомления и, если Tinder её добавил, кнопку ответа. Он всё равно подпадает под формулировки ToS (пункт 22) и позицию Match Group об AI-агентах, но технически его ничто не выделяет из обычного использования.

---

## 5. Последствия блокировки

| Мера | Что известно | Уверенность |
|---|---|---|
| **Предупреждение** | Сообщение в приложении и email. Повторы «могут привести к бану». Предупреждения засчитываются в будущие санкции: по сути система страйков без опубликованных порогов | [ПОДТВЕРЖДЕНО] |
| **Проверка** | Капча, Photo Check (видеоселфи), проверка возраста, ID или устройства, состояние «under review». Часто это первая реакция на «unusual activity» | [ПОДТВЕРЖДЕНО] |
| **Suspension** | Временная мера, затем аккаунт восстанавливается автоматически. Справка называет срок **6 месяцев**, другие сроки не публикуются | [ПОДТВЕРЖДЕНО] |
| **Shadowban** | Упоминается среди инструментов на старой странице без даты. Механика не описана, на shadowban, скорее всего, нельзя подать апелляцию, потому что о нём не уведомляют | Существование [ПОДТВЕРЖДЕНО], детали [ЕДИНИЧНО] |
| **Бан** | Доступ закрыт, профиль удалён, **создавать новые аккаунты нельзя** (2c-26, §2a) | [ПОДТВЕРЖДЕНО] |
| **Бан в других приложениях Match Group** | Обязателен при нарушениях безопасности. **Возможен** при спаме и фейках («we may ban… from our affiliates' services»). Есть случаи совместного бана в Tinder и Hinge | [ПОДТВЕРЖДЕНО] / [ЕДИНИЧНО] |

**Апелляции.** Подаются через Appeal Center (с декабря 2023). **Одна апелляция на каждую меру**, через 6 месяцев её уже не подать. При рассмотрении могут найти новые нарушения. Последний шаг — форма Match Group, повторные обращения через неё *«will not change the outcome»*. Сроков и доли успешных апелляций официально нет; сторонняя оценка 15–25% не проверена.

**К чему привязан бан:**
- **Подтверждено:** телефон, email, IP, «другие идентификаторы»; **биометрический шаблон лица** сравнивается с другими аккаунтами; данные для предотвращения повторной регистрации хранятся *«as long as necessary»*.
- **Не подтверждено:** привязка к устройству (только единичный рассказ) и к способу оплаты.

**Деньги и данные.** Без возврата: Terms §9 и §8c, исключения только по законам отдельных стран. Подписку в App Store или Google Play нужно отменять самому. Скачать свои данные после бана можно, но полученных сообщений там нет.

**Практически:**
- **Бан ≈ потеря Tinder на неопределённый срок** и, возможно, других приложений Match Group (Hinge, OkCupid, PoF, Match, Meetic).
- Расследование 2024–2025 годов показывало, что после бана легко зарегистрироваться снова. Но это было до обязательного Face Check с биометрическим сравнением, и сейчас новый аккаунт того же человека, скорее всего, свяжут со старым. Попытка обойти бан — отдельное нарушение.
- Баны за автоматизацию, вероятно, выносятся автоматически, по категории spam/inauthentic [ПРЕДПОЛОЖЕНИЕ].

---

## 6. Альтернативные архитектуры (за рамками ARCHITECTURE.md v2)

### 6.1. Мост уведомлений на Android — главный кандидат

```
Tinder (Android) ──push──▶ уведомление ОС
                              │ NotificationListenerService
                    ┌─────────▼──────────┐
                    │ Companion app       │ (Kotlin, ваш телефон)
                    │  • парсинг: имя,    │
                    │    текст, MessagingStyle-история
                    │  • RemoteInput reply│◀── одобренный текст
                    └─────────┬──────────┘
                              │ HTTPS через Tailscale
                    ┌─────────▼──────────┐
                    │ Backend (ядро v2)  │ LLM · SQLite · outbox
                    └─────────┬──────────┘
                              │
                          Telegram: карточка → ✅ / ✏️ / 🙋
```

- **Чтение.** Приложение получает заголовок и текст уведомления, а для чатов в стиле `MessagingStyle` — список последних сообщений с отправителем и временем. Так же работают Tasker/AutoNotification, KDE Connect, Pushbullet и Phone Link. [ПОДТВЕРЖДЕНО: механизм Android]
- **Отправка.** Если в уведомлении Tinder есть действие с `RemoteInput`, приложение заполняет его одобренным текстом и вызывает. Сообщение отправляет **само приложение Tinder**, как при ответе с часов. В 2015 году Tinder поддерживал ответ голосом с Android Wear [ПОДТВЕРЖДЕНО, 2015], **есть ли это действие сейчас, неизвестно**.
- **Ограничения:**
  - нет полной истории и анкеты: история копится постепенно из уведомлений и ваших одобренных отправок;
  - пока чат открыт в Tinder, уведомления, скорее всего, не приходят;
  - ваших сообщений, написанных вручную в приложении, в уведомлениях нет, поэтому в транскрипте будут пробелы;
  - уведомления группируются («3 new messages»), и нужно разбирать вложенные;
  - установленному не из магазина приложению на Android 13+ нужно разрешение «Allow restricted settings»;
  - на Android 15+ скрываются только уведомления с одноразовыми кодами;
  - с 2027 года Google вводит глобальную верификацию разработчиков для сторонних APK; есть бесплатный режим до 20 устройств.
- **Новый мэтч:** уведомление содержит, скорее всего, только имя. Для опенера нужна анкета. Варианты: опенер без анкеты, разово переслать скриншот анкеты (одно ручное действие на мэтч) или пропускать опенеры.
- **Риск** — п. 8 и 9 в таблице: очень низкий или низкий.

### 6.2. iPhone — только чтение
- **Shortcuts в iOS 27** («When I receive a notification from…») отдаёт текст уведомления, который можно отправить на webhook. Есть жалобы на пропуски срабатываний (FB25255777). Нужно проверить, запускается ли автоматизация без подтверждения.
- **ANCS:** Linux-машина с Bluetooth (`ancs-client`) получает уведомления iPhone. **Только в радиусе Bluetooth**, то есть фактически дома. Ответить нельзя.
- **EU Accessory Notifications** лицензия Apple запрещает: данные нельзя передавать на серверы и в модели.
- **Mac, iPhone Mirroring:** недоступно в ЕС, хранение уведомлений в базе macOS не проверено.
- Вывод: **на iPhone в лучшем случае автоматическое чтение и ручная отправка.**

### 6.3. Desktop-уведомления tinder.com
Обычная сессия tinder.com в обычном браузере на домашнем ПК, а уведомления читаются на уровне ОС (D-Bus на Linux, `UserNotificationListener` на Windows). В страницу ничего не внедряется. Только чтение, содержимое уведомления неизвестно, при открытой вкладке уведомления могут не показываться. Подходит как запасной канал чтения для владельцев iPhone.

### 6.4. Чего не нашлось
- Официального API или партнёрской интеграции, которая давала бы доступ к сообщениям, нет. Spotify и Instagram добавляют только контент в профиль, приложения для Apple Watch больше нет.
- Download My Data: доставка «в течение нескольких дней», **полученных сообщений нет** (решение ирландского регулятора от 13.10.2026).
- Email: категория «New Message» существует, но текста в письмах, скорее всего, нет.
- **В бандле есть флаги согласия на собственные AI-подсказки сообщений внутри Tinder.** Это единственная одобренная форма «помощи с ответами», но без вашей персонализации и без Telegram. За ней стоит следить.

---

## 7. Независимая рекомендация

### 7.1. Отказаться от автоматизации Tinder Web
- **Playwright (v2):** самообнаруживается в каждом запросе, а убрать признаки значит обходить защиту. Чтение рискует так же, как отправка.
- **Расширение:** работает только пока не попало в правила детектора, который специально нацелен на AI-инструменты в браузере и активно обновляется. Это гонка с защитой, и участвовать в ней я не буду.
- Это решение не про формальный ToS, а про техническую картину: **вероятная поверхность обнаружения у этих вариантов больше всего, и с конца 2026 года её целенаправленно расширяют.**

### 7.2. Строить мост уведомлений на телефоне
- **Android, Reply есть:** полный целевой сценарий. Автоматическое получение, карточка в Telegram, после ✅ компаньон отвечает через уведомление. Tinder вы открываете только для перехвата диалога. Риск — самый низкий из вариантов с автоматической отправкой.
- **Android, Reply нет:** автоматическое получение, а отправка — тап по уведомлению и вставка текста (кнопка «📋» в Telegram). Хуже целевого сценария, но лучше скриншотов: вы ничего не переносите **во входящем** направлении, а опенеры и контекст остаются в агенте.
- **iPhone:** только чтение (Shortcuts в iOS 27, desktop-уведомления, ANCS дома). Отправка вручную. Честно: это заметно слабее цели.

### 7.3. Что сохраняется из ARCHITECTURE.md v2
Ядро, LLM-контекст, персонализация, outbox и машина состояний, Telegram UX, SQLite и стек на TS остаются. Заменяется адаптер `DatingPlatform`: вместо `TinderWebAdapter` — `NotificationBridgeAdapter` (Android-компаньон на Kotlin и HTTP-ingest в backend). Меняется модель истории: она становится неполной, копится из уведомлений, а пробелы явно помечаются.

### 7.4. Новый порядок Фазы 0
1. **10 минут на телефоне** (решающая проверка):
   - есть ли в уведомлении Tinder текст сообщения;
   - стиль `MessagingStyle` с историей или одиночный текст;
   - **есть ли кнопка «Ответить»** (долгое нажатие на уведомление);
   - как ведёт себя серия сообщений;
   - есть ли уведомление, когда приложение на переднем плане.

   Проверить можно готовым приложением для просмотра уведомлений или AutoNotification, ничего не разрабатывая.
2. **Минимальный компаньон:** listener отправляет JSON в backend и сохраняет в SQLite. 72 часа сверки с реальными диалогами: сколько сообщений пропущено, задержка, поведение при группировке.
3. **Проверка Reply**, если кнопка есть: одобренный текст из CLI отправляется через RemoteInput и сверяется с тем, что видно в приложении.
4. **Решение go/no-go** по каналу, затем Фазы 1–3 как в v2.

---

## 8. Открытые вопросы

1. **Android или iPhone?** Это главный развилочный вопрос.
2. Если Android: какая версия, установлено ли приложение из Play, готовы ли вы поставить своё приложение не из магазина (с «Allow restricted settings»)?
3. Нормально ли, что **у агента не будет полной истории диалогов, созданных до запуска**? (Можно один раз загрузить старую историю из экспорта, но в экспорте Tinder нет её сообщений.)
4. **Опенеры:** разово пересылать скриншот анкеты для каждого нового мэтча, генерировать без анкеты или вообще отказаться от опенеров?
5. Готовы ли вы, пока Reply не проверен, к варианту «автоматическое получение и полуручная отправка»?
6. Хотите ли сами посмотреть Reddit (r/Tinder, r/OnlineDating) на свежие истории банов за AI-инструменты? Этот пробел мои инструменты закрыть не смогли.

---

## Источники

**Политика и заявления**
- [Tinder Terms of Use (US, eff. 2026-03-05)](https://policies.tinder.com/terms/us/en)
- [Tinder Community Guidelines](https://policies.tinder.com/community-guidelines/intl/en-gb)
- [Dexerto: Tinder and Hinge ban AI agents (2026-11-11)](https://www.dexerto.com/entertainment/tinder-and-hinge-ban-ai-agents-from-running-profiles-and-dating-for-you-3427393/)
- [Global Dating Insights: Match Group AI agents (2026-11-06)](https://globaldatinginsights.com/featured/match-group-ai-agents-tinder-hinge/)
- [Afterglow: Match Group bans AI dating agents (Dec 2026)](https://afterglow.news/stories/match-group-bans-ai-dating-agents)
- [Hinge: Note on Third-Party Automated Tools](https://help.hinge.co/hc/en-us/articles/49657802257683)

**Механизмы принуждения, апелляции, последствия**
- [Tinder Appeal Center glossary](https://www.help.tinder.com/hc/en-us/articles/22258326365197)
- [My account was warned](https://www.help.tinder.com/hc/en-us/articles/22258437511949)
- [My account is suspended](https://www.help.tinder.com/hc/en-us/articles/41831491555981)
- [My account is banned](https://www.help.tinder.com/hc/en-us/articles/360009042331)
- [Appealing a violation](https://www.help.tinder.com/hc/en-us/articles/22257807219853)
- [Remediation](https://policies.tinder.com/community/trust-and-safety/remediation/intl/en/)
- [Appeals policy](https://policies.tinder.com/community/trust-and-safety/appeals/intl/en/)
- [Match Group Ban Appeals](https://matchsocialsupport1.zendesk.com/hc/en-us/articles/38423111733901-Ban-Appeals)
- [Why we share across Match Group companies](https://www.help.tinder.com/hc/en-us/articles/25749901453197)
- [Privacy Policy](https://policies.tinder.com/privacy/intl/en)
- [Face Check FAQ](https://policies.tinder.com/faq-mandatory-liveness-check/intl/en/)
- [Photo Check data and privacy](https://www.help.tinder.com/hc/en-us/articles/26147205007885)
- [Privacy FAQs](https://www.help.tinder.com/hc/en-us/articles/5349453268877)
- [Refund Requests](https://www.help.tinder.com/hc/en-us/articles/115003521343)
- [TechCrunch: Face Check US rollout (2025-10-22)](https://techcrunch.com/2025/10/22/tinder-will-require-new-users-in-the-us-to-verify-their-identity-with-a-selfie)
- [heise: ban re-registration investigation (2025-02-14)](https://heise.de/-10282984)
- [AAP: Match transparency report Australia (2025-08-28)](https://aapnews.aap.com.au/news/popular-dating-apps-ban-thousands-for-abuse-harassment)
- [Match Group PR: spam removal (2023-06-09)](https://mtch.com/?p=1379)
- [AI Engineer World's Fair 2024: Tinder Trust & Safety](https://www.ai.engineer/talks/kwnCvA9l-TY-ai-frontiers-in-trust-safety-combatting)
- [The Record: JEC report on Match Group (2026-10-14)](https://therecord.media/congressional-probe-faults-match-group-for-failing-to-stop-dating-app-scams)
- [Teamblind: Hinge+Tinder ban](https://www.teamblind.com/post/banned-from-hinge-tinder-at-once-f4thgxkf)

**Случаи блокировок и обратные примеры**
- [pynder #119](https://github.com/charliewolf/pynder/issues/119)
- [pynder #174](https://github.com/charliewolf/pynder/issues/174)
- [pynder #128](https://github.com/charliewolf/pynder/issues/128)
- [TinderBotz Discussion #24](https://github.com/frederikme/TinderBotz/discussions/24)
- [TinderBotz #31](https://github.com/frederikme/TinderBotz/issues/31)
- [dhrubesh/Tinder #12](https://github.com/dhrubesh/Tinder/issues/12)
- [fbessez/Tinder #5](https://github.com/fbessez/Tinder/issues/5)
- [fbessez/Tinder #94](https://github.com/fbessez/Tinder/issues/94)
- [magic-match #1](https://github.com/pdroczar/magic-match/issues/1)
- [T-SWINDLER reviews](https://chromewebstore.google.com/detail/t-swindler-additional-fea/pphglfeabckbjkidhkfibhpjgjgnkgli/reviews)
- [Swiperino reviews](https://extpose.com/ext/mkgakaokochjdcogfimmodejhnbhgpnb/en)
- [Cupido review](https://extpose.com/ext/178442/en)
- [Fortune: Sanders supporters banned (2016)](https://fortune.com/2016/02/05/tinder-bernie-sanders-ban/)
- [Futurism: Tinder bots (2020)](https://futurism.com/the-byte/programmers-creating-bots-flirt-tinder)
- [Teamblind: same opener ban](https://www.teamblind.com/post/psa-you-can-get-banned-from-hinge-if-you-use-the-same-opener-for-everyone-8cjrr6x7)
- [OII: 2017 Labour Tinder bot](https://www.oii.ox.ac.uk/tinder-nightmares-the-promise-and-peril-of-political-bots/)
- [Gizmodo: ChatGPT Tinder bot (Zhadan)](https://gizmodo.com/guy-used-chatgpt-talk-5-000-women-tinder-met-his-wife-1851228179)
- [Biometric Update: Humanity Protocol experiment (2026)](https://www.biometricupdate.com/202602/humanity-protocol-pivots-from-proof-of-personhood-but-sticks-with-palm-biometrics)
- [AI Weekly: Hinge AI agent (2026-12-12)](https://aiweekly.co/alerts/engineers-ai-agent-runs-his-hinge-profile-lands-49-matches)
- [Grigorij-Dudnik/TinderGPT](https://github.com/Grigorij-Dudnik/TinderGPT)
- [TechCrunch: Hinge ban case (Oct 2026)](https://techcrunch.com/?p=3192903)

**Детекция в целом**
- [DataDome: headless Chrome & CDP signal](https://datadome.co/threat-research/how-new-headless-chrome-the-cdp-signal-are-impacting-bot-detection/)
- [Castle: CDP detection signal](https://blog.castle.io/why-a-classic-cdp-bot-detection-signal-suddenly-stopped-working-and-nobody-noticed/)
- [Arkose Labs: online dating case study](https://www.casestudies.com/company/arkose-labs/case-study/online-dating-platform-ghosts-lone-fraudsters-using-arkose-labs)
- Клиентский бандл tinder.com, сборка от 2026-12-21 (первичный анализ; в репозиторий не сохраняется)

**Альтернативные каналы**
- [Tinder press room: Android Wear reply (2015-07-11)](https://www.tinderpressroom.com/its-swiperight-time/)
- [cheateye.ai: Tinder notification content](https://www.cheateye.ai/blog/what-does-a-tinder-notification-look-like)
- [Wear OS notifications](https://developer.android.com/training/wearables/notifications)
- [KDE Connect quick reply (D5993)](https://phabricator.kde.org/D5993)
- [KDE bug 497676: Android 15 sensitive notifications](https://bugs.kde.org/show_bug.cgi?id=497676)
- [Google: restricted settings](https://support.google.com/android/answer/12623953?hl=en)
- [9to5Google: Android 15 sideload restrictions](https://9to5google.com/2024/09/12/android-15-sideloaded-apps-restrictions/)
- [Android 18 changes](https://developer.android.com/about/versions/18/features-and-changes)
- [ItsAzni/NotificationForwarder](https://github.com/ItsAzni/NotificationForwarder)
- [MacStories: iOS 27 Shortcuts](https://www.macstories.net/stories/ios-and-ipados-27-review/13/)
- [Apple forums: notification automation issue](https://developer.apple.com/forums/thread/852334)
- [Apple ANCS specification](https://developer.apple.com/library/content/documentation/CoreBluetooth/Reference/AppleNotificationCenterServiceSpecification/Specification/Specification.html)
- [ancs-client (Codeberg)](https://codeberg.org/chf/ancs-client)
- [MacRumors: Accessory Notifications rules](https://www.macrumors.com/2026/03/31/apple-sets-privacy-rules-live-activities-alerts/)
- [Microsoft: UserNotificationListener](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/notification-listener)
- [PPC Land: Tinder data download & Irish DPC](https://ppc.land/tinders-data-download-cut-41-fields-to-a-single-count-irish-regulator-finds/)
- [Tinder help: managing notifications](https://www.help.tinder.com/hc/en-us/articles/115003340683-Managing-your-notifications)
