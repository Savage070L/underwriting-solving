// Cloudflare Worker — BIN lookup proxy
// Deploys to: https://bin-lookup.<your-subdomain>.workers.dev
// Only proxies BIN lookups to pk.uchet.kz and esepte.e-qazyna.kz. No data stored.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
  async fetch(request) {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const bin = url.searchParams.get('bin');

    if (!bin || !/^\d{12}$/.test(bin)) {
      return jsonResponse({ error: 'Invalid BIN. Must be 12 digits.' }, 400);
    }

    // full=1 — досье: дополнительно тянем разделы карточки (РНН, ОКПО, адрес,
    // руководитель). Пакетная проверка реестра их не запрашивает: ей нужен
    // только вердикт «есть гос. участие / нет».
    const full = url.searchParams.get('full') === '1';

    // Run both lookups in parallel
    const [addressResult, govResult] = await Promise.allSettled([
      fetchAddress(bin),
      fetchGovParticipation(bin, full),
    ]);

    const result = {
      bin,
      address: addressResult.status === 'fulfilled' ? addressResult.value : null,
      gov: govResult.status === 'fulfilled' ? govResult.value : null,
    };

    return jsonResponse(result, 200);
  },
};

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

// ===== pk.uchet.kz — address lookup =====
async function fetchAddress(bin) {
  const resp = await fetch('https://pk.uchet.kz/api/web/company/search/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      // Без Origin pk.uchet.kz отвечает 403 на любой запрос к /api/web — адрес
      // переставал приходить вообще. Проверено: короткий UA + Origin → 200,
      // полный UA без Origin → 403, т.е. дело именно в Origin.
      'Origin': 'https://pk.uchet.kz',
      'Referer': 'https://pk.uchet.kz/',
    },
    body: JSON.stringify({ page: '1', size: 10, value: bin }),
  });

  if (!resp.ok) return null;

  const data = await resp.json();
  const companies = data.data || data.results || data || [];
  const list = Array.isArray(companies) ? companies : [companies];
  const company = list.find(c => c.bin === bin);

  if (!company) return null;

  return {
    name: company.name || null,
    address: company.address || null,
    head: company.head_fullname || null,
    status: company.status || null,
  };
}

// ===== e-Qazyna (esepte) — gov participation lookup =====
// Старый портал gr5.e-qazyna.kz выключен (запросы висят до таймаута), вместе с
// ним и «первая версия» gr5.e-esepte.kz — хост больше не резолвится. Реестр
// переехал на https://esepte.e-qazyna.kz, и это уже не форма на Yoda с CSRF и
// multipart-POST, а обычный GET-поиск. Поток:
//   1) GET /ru/object/list?flBin={БИН} — «Всего записей N» + ссылка на карточку.
//      Этого ОДНОГО запроса (~0,2 с) хватает для вердикта «есть гос. участие /
//      нет», а это всё, что нужно пакетной проверке реестра. Старый портал
//      требовал трёх (GET за CSRF + POST поиска + GET карточки).
//   2) full=1 — разделы карточки /ru/object/card/{id}/group?Group=… (реестр,
//      ГБД ЮЛ, адрес, контакты, капитал): доля гос. участия, РНН, ОКПО, ОПФ,
//      КФС, отрасли, даты госрегистрации, адрес, первый руководитель. Тянутся
//      параллельно, каждый ~0,12 с. Это для досье и одиночной проверки БИН.
// Карточку НЕ запрашиваем через /sc-profile: этот эндпоинт агрегирует 43
// внешние системы и отвечает ~3 с — на реестре в 16 тысяч строк недопустимо,
// а всё нужное есть в лёгких разделах.
const ESEPTE_ORIGIN = 'https://esepte.e-qazyna.kz';
const ESEPTE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

function esepteFetch(path) {
  return fetch(ESEPTE_ORIGIN + path, {
    headers: {
      'User-Agent': ESEPTE_UA,
      'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Referer': ESEPTE_ORIGIN + '/ru/object/list',
    },
    redirect: 'follow',
  });
}

// Шаг 1 — поиск по БИН. Возвращает null, если источник не ответил (это НЕ то же
// самое, что «не найден»: «не найден» — это осознанный вердикт found:false).
async function esepteSearch(bin) {
  const resp = await esepteFetch('/ru/object/list?flBin=' + encodeURIComponent(bin));
  if (!resp.ok) return null;
  const html = await resp.text();

  // Счётчик результатов — единственный надёжный признак «найдено / не найдено»:
  // шаблон страницы всегда несёт скрытый текст «ничего не найдено», поэтому
  // искать его в тексте нельзя.
  const totalMatch = html.match(/ar-total-val[^>]*>\s*(\d+)\s*</);
  if (!totalMatch) return null;              // разметка сменилась — не врём «нет»
  const total = Number(totalMatch[1]);
  if (!total) return { found: false, total: 0 };

  // Результаты — <ul class="ar-list"><li>…</li></ul>, внутри каждого <li>:
  // ссылка на карточку /ru/object/card/{id}/view, название (.ar-li-t), БИН
  // (.ar-bin) и два бейджа (.ar-badge) — статус и блокировка. Режем по <li>,
  // а не по тегу <a> с набором атрибутов: порядок атрибутов и классы обёрток
  // меняются от релиза к релизу, а структура списка — нет.
  const items = [];
  for (const block of html.split(/<li\b/i).slice(1)) {
    const idMatch = block.match(/\/ru\/object\/card\/(\d+)\/view/);
    if (!idMatch) continue;
    const badges = [];
    const bRe = /class=['"]ar-badge[^'"]*['"][^>]*>([\s\S]*?)<\/span>/g;
    let b;
    while ((b = bRe.exec(block)) !== null) badges.push(htmlToText(b[1]));
    items.push({
      id: idMatch[1],
      name: pick(block, /class=['"]ar-li-t['"][^>]*>([\s\S]*?)<\/div>/),
      bin: pick(block, /class=['"]ar-bin['"][^>]*>([\s\S]*?)<\/span>/),
      status: badges[0] || null,
      block: badges[1] || null,
    });
  }
  // Поиск по flBin — «начинается с», поэтому ответ может содержать и чужие
  // записи: берём ту, где БИН совпал ТОЧНО. Если точного совпадения нет —
  // в реестре этого БИН нет, что бы ни показывал счётчик.
  const hit = items.find(it => it.bin === String(bin));
  if (!hit) return { found: false, total };
  return { found: true, total, ...hit };

  function pick(src, re) {
    const mm = src.match(re);
    return mm ? htmlToText(mm[1]) : null;
  }
}

// Шаг 2 (только full=1) — разделы карточки как пары «ярлык → значение».
// Разметка разделов единообразна: <dt>ярлык</dt><dd>значение</dd>, а группы
// полей размечены <div class="goc-kv-g">Заголовок</div>. Заголовки отдаём как
// «— Заголовок —»: досье рисует такую строку разделителем (см. _secSourceCards).
const ESEPTE_GROUPS = [
  ['registry', 'Реестр'],
  ['capital', 'Уставный капитал и гос. участие'],
  ['gbdul', 'ГБД ЮЛ'],
  ['address', 'Адрес'],
  ['contacts', 'Контакты'],
];

async function esepteGroups(id) {
  const out = [];
  const parts = await Promise.allSettled(ESEPTE_GROUPS.map(async ([group, title]) => {
    const resp = await esepteFetch('/ru/object/card/' + id + '/group?Group=' + group);
    if (!resp.ok) return null;
    const rows = parseEsepteKv(await resp.text());
    return rows && rows.length ? { title, rows } : null;
  }));
  for (const p of parts) {
    if (p.status !== 'fulfilled' || !p.value) continue;
    out.push(['— ' + p.value.title + ' —', '']);
    out.push(...p.value.rows);
  }
  return out;
}

function parseEsepteKv(html) {
  const rows = [];
  // Один проход по разметке: и заголовки групп, и пары dt/dd — чтобы сохранить
  // их исходный порядок.
  const re = /<div[^>]+class=['"]goc-kv-g['"][^>]*>([\s\S]*?)<\/div>|<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[1] != null) {
      const g = htmlToText(m[1]);
      if (g) rows.push(['— ' + g + ' —', '']);
      continue;
    }
    const k = htmlToText(m[2]);
    const v = htmlToText(m[3]);
    if (k && v && v !== '—') rows.push([k, v]);
  }
  return rows;
}

// Доля приходит из карточки уже отформатированной («10%», «0,50%», «100%»).
// Нормализуем только пробел перед знаком и отбрасываем «—»/пустое.
function esepteShare(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t || t === '—') return null;
  return /%$/.test(t) ? t.replace(/\s*%$/, ' %') : t + ' %';
}

// Сам лукап. Форма ответа не изменилась — { found, share, name, status,
// objectId, extra } — поэтому приложение (BatchAR._lookupEgov, досье, одиночная
// проверка БИН) работает без правок; внутри extra стало больше полей.
async function fetchGovParticipation(bin, full) {
  const hit = await esepteSearch(bin);
  if (!hit) return null;                       // источник не ответил — не врём «нет»
  const base = {
    found: !!hit.found, share: null, name: hit.name || null,
    status: hit.status || null, objectId: hit.id || null,
    source: 'esepte.e-qazyna.kz', full: !!full,
  };
  if (!hit.found || !hit.id || !full) return base;

  const rows = await esepteGroups(hit.id).catch(() => []);
  // Доля гос. участия лежит в разделе «Уставный капитал и гос. участие»
  // строкой «Гос. участие» («10%»). Для ГУ и казённых предприятий раздела нет
  // вовсе — доля там не ведётся, и это не ошибка: участие определяется самим
  // фактом присутствия в реестре.
  const shareRow = rows.find(([k]) => /^Гос\. участие$/i.test(k));
  base.share = shareRow ? esepteShare(shareRow[1]) : null;

  const extra = [];
  const put = (k, v) => { if (v != null && v !== '' && v !== '—') extra.push([k, String(v)]); };
  put('Идентификатор объекта', hit.id);
  extra.push(...rows);
  base.extra = extra.length ? extra : null;
  return base;
}

// html → плоский текст с сохранением переводов строк (br и блочные теги).
// Многострочные значения в карточке реестра — норма («Орган гос.управления»
// несёт РНН, БИН, адрес и контакты), поэтому переносы не схлопываем.
function htmlToText(html) {
  return decodeHtmlEntities(
    String(html)
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|dd|dt|td|th|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\r/g, '')
    .split('\n')
    .map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
}
