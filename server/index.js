import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { openDatabase } from './db.js';
import { runJob } from './jobs.js';
import { getLiveSnapshot, getAllLiveSnapshot, startLivePoller, stopLivePoller } from './live.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { errorMessage } from './util.js';
import {
  MAX_UPSTREAM_BYTES,
  MAX_TILE_BYTES,
  detectImageType,
  isJsonContentType,
  readBodyLimited,
} from './http.js';

const startedAt = Date.now();
const liveCache = new Map();
let liveCacheBytes = 0;

const LIVE_CACHE_MAX_ENTRIES = 400;
const LIVE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const TRANSPORTS = new Set(['bus', 'trolleybus', 'tram', 'routetaxi']);
const ROUTE_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,15}$/u;
const NUMERIC_ID_RE = /^\d{1,12}$/;
const BOOL_RE = /^(true|false)$/i;

function isTransport(value) {
  return TRANSPORTS.has(value);
}

function isRouteNumber(value) {
  return ROUTE_RE.test(value);
}

function isNumericId(value) {
  return NUMERIC_ID_RE.test(value);
}

function isBooleanText(value) {
  return BOOL_RE.test(value);
}

/**
 * Прокси наружу отдаёт только эти read-only методы внешнего API.
 * Параметры запроса фильтруются и валидируются — лишние и некорректные
 * значения в upstream не уходят.
 */
const UPSTREAM_ALLOWLIST = {
  '/api/v1/geoinfomar': { transport: isTransport, route: isRouteNumber },
  '/api/v1/stops': {},
  '/api/v1/vehicleState': { id: isNumericId },
  '/api/v1/scheduleDay': { transport: isTransport, route: isRouteNumber },
  '/api/v1/scoreboard': { idStop: isNumericId, txt: isBooleanText },
};

function log(...args) {
  console.log('[api]', ...args);
}

function cacheEntryBytes(value) {
  return value?.result?.body?.length || 0;
}

function cacheDelete(key) {
  const value = liveCache.get(key);
  if (!value) return;
  liveCacheBytes = Math.max(0, liveCacheBytes - cacheEntryBytes(value));
  liveCache.delete(key);
}

function cacheSet(key, value) {
  if (liveCache.has(key)) cacheDelete(key);

  const size = cacheEntryBytes(value);
  if (size > LIVE_CACHE_MAX_BYTES) return;

  while (
    liveCache.size >= LIVE_CACHE_MAX_ENTRIES ||
    (size > 0 && liveCacheBytes + size > LIVE_CACHE_MAX_BYTES)
  ) {
    const oldestKey = liveCache.keys().next().value;
    if (oldestKey === undefined) break;
    cacheDelete(oldestKey);
  }

  liveCache.set(key, value);
  liveCacheBytes += size;
}

const cacheCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const key of [...liveCache.keys()]) {
    const value = liveCache.get(key);
    if (!value || value.expires <= now) cacheDelete(key);
  }
}, 60_000);
cacheCleanupTimer.unref?.();

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function parseDirection(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function routeList(db, url) {
  const transport = (url.searchParams.get('transport') || '').trim().slice(0, 32);
  const search = (url.searchParams.get('q') || '').trim().slice(0, 100);

  let sql = `
    SELECT r.id, r.mtype, r.numl, r.name, r.active, r.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM route_variants v WHERE v.route_id = r.id) AS variants,
      (SELECT g.status
         FROM route_variants v
         JOIN geometry_versions g ON g.id = v.current_geometry_id
        WHERE v.route_id = r.id
        ORDER BY CASE g.status
          WHEN 'stable' THEN 0
          WHEN 'provisional' THEN 1
          WHEN 'placeholder' THEN 2
          ELSE 3 END
        LIMIT 1) AS geometryStatus
    FROM routes r
    WHERE r.active = 1`;
  const params = [];

  if (transport) {
    sql += ' AND r.mtype = ?';
    params.push(transport);
  }
  if (search) {
    sql += ' AND r.numl LIKE ?';
    params.push(`%${search}%`);
  }

  sql += ' ORDER BY r.mtype, CAST(r.numl AS INTEGER), r.numl';
  return db.prepare(sql).all(...params);
}

function findRouteGeometry(db, routeId, direction) {
  let sql = `
    SELECT v.id AS variantId, v.direction, v.headsign, v.valid_from AS validFrom, v.valid_to AS validTo,
           g.id AS geometryId, g.geometry, g.source, g.status, g.confidence,
           g.length_m AS length, g.stats, g.created_at AS updatedAt
    FROM route_variants v
    JOIN geometry_versions g ON g.id = v.current_geometry_id
    WHERE v.route_id = ?`;
  const params = [routeId];

  if (direction !== null) {
    sql += ' AND v.direction = ?';
    params.push(direction);
  }

  sql += `
    ORDER BY CASE g.status WHEN 'stable' THEN 0 WHEN 'provisional' THEN 1 WHEN 'placeholder' THEN 2 ELSE 3 END,
             v.direction
    LIMIT 1`;

  const row = db.prepare(sql).get(...params);
  if (!row) return null;

  const geometry = JSON.parse(row.geometry);
  let stats = {};
  try {
    stats = JSON.parse(row.stats || '{}');
  } catch {
    stats = {};
  }

  return {
    variant: {
      id: row.variantId,
      direction: row.direction,
      headsign: row.headsign,
      validFrom: row.validFrom,
      validTo: row.validTo,
    },
    geometryId: row.geometryId,
    source: row.source,
    status: row.status,
    confidence: row.confidence,
    length: row.length,
    stats,
    updatedAt: row.updatedAt,
    geometry,
  };
}

function routeDetail(db, routeId) {
  const route = db
    .prepare(
      `SELECT id, mtype, numl, name, active, created_at AS createdAt, updated_at AS updatedAt
       FROM routes WHERE id = ?`,
    )
    .get(routeId);
  if (!route) return null;

  const variants = db
    .prepare(
      `SELECT v.id, v.direction, v.headsign, v.valid_from AS validFrom, v.valid_to AS validTo,
              g.id AS geometryId, g.source, g.status, g.confidence, g.length_m AS length,
              g.created_at AS updatedAt,
              (SELECT COUNT(*) FROM route_variant_stops rs WHERE rs.variant_id = v.id) AS stops
       FROM route_variants v
       LEFT JOIN geometry_versions g ON g.id = v.current_geometry_id
       WHERE v.route_id = ?
       ORDER BY v.direction`,
    )
    .all(routeId);

  const operators = db
    .prepare(
      `SELECT park_name AS parkName, sample_count AS sampleCount, last_seen AS lastSeen
       FROM route_operators WHERE route_id = ?
       ORDER BY sample_count DESC`,
    )
    .all(routeId);

  const total = operators.reduce((sum, item) => sum + item.sampleCount, 0) || 1;
  for (const operator of operators) {
    operator.share = Number((operator.sampleCount / total).toFixed(3));
  }

  return { ...route, variants, operators };
}

function variantStops(db, variantId) {
  return db
    .prepare(
      `SELECT rs.seq, s.stop_id AS stopId, s.name, s.name_ru AS nameRu, s.name_by AS nameBy,
              s.name_en AS nameEn, s.lat, s.lon
       FROM route_variant_stops rs
       JOIN stops s ON s.stop_id = rs.stop_id
       WHERE rs.variant_id = ?
       ORDER BY rs.seq`,
    )
    .all(variantId);
}

function findVariant(db, routeId, direction) {
  let sql = 'SELECT id, direction, headsign FROM route_variants WHERE route_id = ?';
  const params = [routeId];
  if (direction !== null) {
    sql += ' AND direction = ?';
    params.push(direction);
  }
  sql += ' ORDER BY direction LIMIT 1';
  return db.prepare(sql).get(...params);
}

function cachedFetch(url) {
  const now = Date.now();
  const cached = liveCache.get(url);
  if (cached && cached.expires > now) return cached.promise;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
  const promise = fetch(url, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: controller.signal,
    cache: 'no-store',
  })
    .then(async (response) => {
      const contentType = response.headers.get('content-type') || '';
      if (!response.ok) {
        throw new Error(`upstream HTTP ${response.status}`);
      }
      if (response.status !== 204 && !isJsonContentType(contentType)) {
        throw new Error('upstream returned non-JSON content type');
      }

      const body = await readBodyLimited(response, MAX_UPSTREAM_BYTES);
      const result = {
        status: response.status,
        contentType: 'application/json; charset=utf-8',
        body,
      };
      cacheSet(url, { expires: now + config.liveCacheMs, result });
      return result;
    })
    .finally(() => clearTimeout(timer));

  cacheSet(url, { expires: now + 1_000, promise });
  return promise;
}

function buildUpstreamTarget(url) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const allowedParams = UPSTREAM_ALLOWLIST[pathname];
  if (!allowedParams) return null;

  const params = new URLSearchParams();
  for (const [key, validate] of Object.entries(allowedParams)) {
    const value = url.searchParams.get(key);
    if (value === null || value === '') continue;
    if (!validate(value)) return { invalid: true };
    params.set(key, value);
  }

  const query = params.toString();
  return { target: `${config.apiOrigin}${pathname}${query ? `?${query}` : ''}` };
}

async function proxyUpstream(req, res, url) {
  const built = buildUpstreamTarget(url);
  if (!built) {
    sendError(res, 404, 'Не найдено');
    return;
  }
  if (built.invalid) {
    sendError(res, 400, 'Некорректный параметр запроса');
    return;
  }

  const target = built.target;

  try {
    const cached = liveCache.get(target);
    let result;

    if (cached?.result && cached.expires > Date.now()) {
      result = cached.result;
    } else {
      result = await cachedFetch(target);
    }

    res.writeHead(result.status, {
      'Content-Type': result.contentType,
      'Content-Length': result.body.length,
      'Cache-Control': 'no-store',
    });
    res.end(result.body);
  } catch (error) {
    log('proxy error', errorMessage(error));
    sendError(res, 502, 'Не удалось получить данные из API');
  }
}

function parseMapsByTilePath(pathname) {
  const match = pathname.match(/^\/api\/tiles\/mapsby\/(\d{1,2})\/(\d{1,8})\/(\d{1,8})$/);
  if (!match) return null;

  const z = Number(match[1]);
  const y = Number(match[2]);
  const x = Number(match[3]);
  if (z > 17) return null;

  const max = 2 ** z - 1;
  if (x > max || y > max) return null;

  return { z, y, x };
}

/**
 * Прокси тайлов схемы maps.by: ключ хранится только на сервере.
 * В Docker перед backend стоит nginx с proxy_cache, поэтому upstream
 * дёргается только на промах кэша.
 */
async function proxyMapsByTile(res, tile) {
  if (!config.mapsByKey) {
    sendError(res, 503, 'Прокси карты не настроен');
    return;
  }

  const tileUrl =
    `${config.mapsByOrigin}/api/wmts/noLabel/QGIS/${tile.z}/${tile.y}/${tile.x}` +
    `?apiKey=${encodeURIComponent(config.mapsByKey)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.mapsByTileTimeoutMs);

  try {
    const response = await fetch(tileUrl, {
      headers: {
        Accept: 'image/png,image/webp,image/*;q=0.8,*/*;q=0.5',
        'User-Agent': 'minsktrans-tile-proxy/1.0',
      },
      redirect: 'error',
      signal: controller.signal,
      cache: 'no-store',
    });

    if (!response.ok) {
      if (response.status === 404) sendError(res, 404, 'Тайл не найден');
      else sendError(res, 502, 'Не удалось получить тайл карты');
      return;
    }

    const body = await readBodyLimited(response, MAX_TILE_BYTES);
    const imageType = detectImageType(body);
    if (!imageType) {
      throw new Error('maps.by returned non-image body');
    }

    res.writeHead(200, {
      'Content-Type': imageType,
      'Content-Length': body.length,
      'Cache-Control': 'public, max-age=1209600, immutable',
    });
    res.end(body);
  } catch (error) {
    log('tile proxy error', errorMessage(error));
    sendError(res, 502, 'Не удалось получить тайл карты');
  } finally {
    clearTimeout(timer);
  }
}

async function handle(db, req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET') {
    sendError(res, 405, 'Метод не поддерживается');
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/api/health') {
    const stops = db.prepare('SELECT COUNT(*) AS count FROM stops').get();
    const routes = db.prepare('SELECT COUNT(*) AS count FROM routes').get();
    const variants = db.prepare('SELECT COUNT(*) AS count FROM route_variants').get();

    sendJson(res, 200, {
      status: 'ok',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      counts: {
        stops: Number(stops.count),
        routes: Number(routes.count),
        variants: Number(variants.count),
      },
    });
    return;
  }

  if (path === '/api/live/vehicles') {
    const transport = (url.searchParams.get('transport') || 'all').trim();

    try {
      if (transport === 'all') {
        sendJson(res, 200, await getAllLiveSnapshot(db));
        return;
      }

      if (!['bus', 'trolleybus', 'tram'].includes(transport)) {
        sendError(res, 400, 'Неизвестный тип транспорта');
        return;
      }

      sendJson(res, 200, await getLiveSnapshot(db, transport));
    } catch (error) {
      log('live error', errorMessage(error));
      sendError(res, 502, 'Не удалось получить данные о транспорте');
    }
    return;
  }

  if (path === '/api/routes') {
    sendJson(res, 200, { routes: routeList(db, url) });
    return;
  }

  const routeMatch = path.match(/^\/api\/routes\/(\d+)(?:\/(geometry|stops))?$/);
  if (routeMatch) {
    const routeId = Number(routeMatch[1]);
    const part = routeMatch[2] || '';
    const direction = parseDirection(url.searchParams.get('direction'));

    if (part === 'geometry') {
      const geometry = findRouteGeometry(db, routeId, direction);
      if (!geometry) {
        sendError(res, 404, 'Геометрия маршрута не найдена');
        return;
      }
      sendJson(res, 200, geometry);
      return;
    }

    if (part === 'stops') {
      const variant = findVariant(db, routeId, direction);
      if (!variant) {
        sendError(res, 404, 'Маршрут не найден');
        return;
      }
      sendJson(res, 200, {
        variant,
        stops: variantStops(db, variant.id),
      });
      return;
    }

    const detail = routeDetail(db, routeId);
    if (!detail) {
      sendError(res, 404, 'Маршрут не найден');
      return;
    }
    sendJson(res, 200, detail);
    return;
  }

  if (path === '/api/route-geometry') {
    const transport = (url.searchParams.get('transport') || '').trim();
    const routeNumber = (url.searchParams.get('route') || '').trim();
    const direction = parseDirection(url.searchParams.get('direction'));

    if (!transport || !routeNumber) {
      sendError(res, 400, 'Нужны параметры transport и route');
      return;
    }

    const route = db
      .prepare('SELECT id, mtype, numl, name FROM routes WHERE mtype = ? AND numl = ?')
      .get(transport, routeNumber);
    if (!route) {
      sendError(res, 404, 'Маршрут не найден');
      return;
    }

    const geometry = findRouteGeometry(db, route.id, direction);
    if (!geometry) {
      sendError(res, 404, 'Геометрия маршрута не найдена');
      return;
    }

    sendJson(res, 200, { route, ...geometry });
    return;
  }

  if (path === '/api/stops') {
    const search = (url.searchParams.get('q') || '').trim().slice(0, 100);
    const parsedLimit = Math.trunc(Number(url.searchParams.get('limit')));
    const limit = Math.min(5_000, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 5_000));

    // Показываем только остановки, которые входят в остановки хотя бы одного
    // активного варианта маршрута (то есть по ним есть расписание/маршрут).
    let sql = `
      SELECT s.stop_id AS stopId, s.name, s.name_ru AS nameRu, s.name_by AS nameBy,
             s.name_en AS nameEn, s.lat, s.lon, s.active
        FROM stops s
       WHERE s.active = 1
         AND EXISTS (
           SELECT 1
             FROM route_variant_stops rs
             JOIN route_variants v ON v.id = rs.variant_id
             JOIN routes r ON r.id = v.route_id
            WHERE rs.stop_id = s.stop_id
              AND r.active = 1
         )`;
    const params = [];
    if (search) {
      sql += ' AND s.name LIKE ?';
      params.push(`%${search}%`);
    }
    sql += ' ORDER BY s.name LIMIT ?';
    params.push(limit);
    sendJson(res, 200, { stops: db.prepare(sql).all(...params) });
    return;
  }

  const stopRoutesMatch = path.match(/^\/api\/stops\/(\d+)\/routes$/);
  if (stopRoutesMatch) {
    const stopId = Number(stopRoutesMatch[1]);
    const routes = db
      .prepare(
        `SELECT DISTINCT r.id, r.mtype, r.numl, r.name
         FROM route_variant_stops rs
         JOIN route_variants v ON v.id = rs.variant_id
         JOIN routes r ON r.id = v.route_id
         WHERE rs.stop_id = ? AND r.active = 1
         ORDER BY r.mtype, r.numl`,
      )
      .all(stopId);
    sendJson(res, 200, { stopId, routes });
    return;
  }

  if (path.startsWith('/api/v1/')) {
    await proxyUpstream(req, res, url);
    return;
  }

  const mapsByTile = parseMapsByTilePath(path);
  if (mapsByTile) {
    await proxyMapsByTile(res, mapsByTile);
    return;
  }

  sendError(res, 404, 'Не найдено');
}

export function createApiServer(db) {
  return http.createServer((req, res) => {
    handle(db, req, res).catch((error) => {
      log('request error', errorMessage(error));
      if (!res.headersSent) sendError(res, 500, 'Внутренняя ошибка сервера');
      else res.end();
    });
  });
}

export async function main() {
  const db = openDatabase(config.dbFile);
  const server = createApiServer(db);

  if (!config.mapsByKey) {
    log('MAPS_BY_API_KEY не задан — прокси тайлов maps.by вернёт 503');
  }

  server.listen(config.apiPort, config.apiHost, () => {
    log(`слушаю http://${config.apiHost}:${config.apiPort}`);
  });

  startScheduler(db);
  startLivePoller(db);

  const shutdown = () => {
    log('останавливаюсь');
    stopScheduler();
    stopLivePoller();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { handle, runJob };
