/**
 * Клиент официального трека маршрута с minsktrans.by.
 *
 * Источник: POST /lookout_yard/Data/Track
 *   p=minsk&tt=bus|trolleybus|tram&r=<номер маршрута>
 *
 * Endpoint защищён ASP.NET anti-forgery токеном и cookie сессии, поэтому:
 *  1) получаем страницу /lookout_yard/Home/Index/minsk;
 *  2) забираем cookie и hidden-поле __RequestVerificationToken;
 *  3) отправляем POST с этим токеном.
 *
 * Токен живёт в рамках сессии; при 4xx/5xx или не-JSON ответе сессия
 * обновляется и запрос повторяется один раз. Запросы сериализуются
 * с небольшой паузой, чтобы не создавать нагрузку на сайт.
 */

import { config } from './config.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

let session = null;
let queue = Promise.resolve();
let lastRequestAt = 0;

class LookoutError extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.name = 'LookoutError';
    this.retryable = retryable;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function baseUrl() {
  return config.lookoutBase.replace(/\/+$/, '');
}

/**
 * Жёсткий дедлайн: даже если fetch завис на DNS/соединении и не реагирует
 * на abort, job продолжит работу и посчитает ошибку.
 */
function raceTimeout(promise, timeoutMs, label) {
  let timer;

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new LookoutError(`${label}: таймаут ${timeoutMs} мс`, false)),
      timeoutMs,
    );
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.lookoutTimeoutMs);

  try {
    return await raceTimeout(
      fetch(url, { ...options, signal: controller.signal }),
      config.lookoutTimeoutMs + 1_000,
      'lookout',
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Последовательная очередь с паузой между сетевыми запросами. */
function schedule(task) {
  const run = queue.then(async () => {
    const wait = config.lookoutDelayMs - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      lastRequestAt = Date.now();
    }
  });

  queue = run.catch(() => {});
  return run;
}

function cookiesFrom(response) {
  let list = [];

  if (typeof response.headers.getSetCookie === 'function') {
    list = response.headers.getSetCookie();
  } else {
    const raw = response.headers.get('set-cookie');
    if (raw) list = [raw];
  }

  return list
    .map((value) => String(value).split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

async function createSession() {
  const response = await fetchWithTimeout(`${baseUrl()}/Home/Index/minsk`, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'ru',
      'User-Agent': USER_AGENT,
    },
    redirect: 'follow',
  });

  if (!response.ok) {
    throw new LookoutError(`HTTP ${response.status} при получении страницы`, true);
  }

  const html = await response.text();
  const token = html.match(
    /name="__RequestVerificationToken"[^>]*value="([^"]+)"/,
  )?.[1];

  if (!token) {
    throw new LookoutError('На странице не найден __RequestVerificationToken', true);
  }

  session = {
    token,
    cookie: cookiesFrom(response),
    createdAt: Date.now(),
  };

  return session;
}

async function getSession(force = false) {
  const stale =
    !session ||
    Date.now() - session.createdAt > config.lookoutSessionTtlMs;

  if (force || stale) return schedule(createSession);
  return session;
}

async function requestService(current, action, params = {}) {
  return schedule(async () => {
    const body = new URLSearchParams({
      p: 'minsk',
      ...params,
      __RequestVerificationToken: current.token,
    });

    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'ru',
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://minsktrans.by',
      Referer: `${baseUrl()}/Home/Index/minsk`,
      'User-Agent': USER_AGENT,
    };

    if (current.cookie) headers.Cookie = current.cookie;

    const response = await fetchWithTimeout(`${baseUrl()}/Data/${action}`, {
      method: 'POST',
      headers,
      body,
    });

    if (response.status === 400 || response.status === 403 || response.status === 500) {
      throw new LookoutError(`HTTP ${response.status}`, true);
    }
    if (!response.ok) {
      throw new LookoutError(`HTTP ${response.status}`, false);
    }

    const text = await response.text();
    if (!text.trim()) return null;

    try {
      return JSON.parse(text);
    } catch {
      throw new LookoutError('Ответ не является JSON', true);
    }
  });
}

async function withRetrySession(action, params) {
  let current = await getSession();

  try {
    return await requestService(current, action, params);
  } catch (error) {
    if (!error?.retryable) throw error;

    // Сессия/токен могли истечь — обновляем и пробуем ещё раз.
    session = null;
    current = await getSession(true);
    return requestService(current, action, params);
  }
}

function parsePoints(payload) {
  const points = Array.isArray(payload?.PointsA)
    ? payload.PointsA
    : Array.isArray(payload?.PointsB)
      ? payload.PointsB
      : [];

  const line = [];

  for (const point of points) {
    const lat = Number(point?.Latitude);
    const lon = Number(point?.Longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;

    const previous = line[line.length - 1];
    if (previous && previous[0] === lon && previous[1] === lat) continue;
    line.push([lon, lat]);
  }

  if (line.length < 2) return null;

  return line;
}

/**
 * Трек маршрута: { line: [[lon, lat], ...] } или null,
 * если маршрут не найден в источнике.
 */
export async function fetchTrack(transport, route) {
  if (!config.lookoutEnabled) return null;

  const payload = await withRetrySession('Track', {
    tt: String(transport),
    r: String(route),
  });
  const line = parsePoints(payload);
  return line ? { line } : null;
}

/**
 * Список маршрутов портала для типа транспорта:
 * [{ numl, name }, ...]. Используется для снятия офлайн-снимка треков.
 */
export async function fetchRouteList(transport) {
  if (!config.lookoutEnabled) return [];

  const payload = await withRetrySession('RouteList', { tt: String(transport) });
  const routes = Array.isArray(payload?.Routes) ? payload.Routes : [];
  const result = [];
  const seen = new Set();

  for (const item of routes) {
    const numl = String(item?.Number ?? item?.number ?? '').trim();
    if (!numl || seen.has(numl)) continue;
    seen.add(numl);
    result.push({
      numl,
      name: String(item?.Name ?? item?.name ?? '').trim(),
    });
  }

  return result;
}

export function resetLookoutSession() {
  session = null;
}
