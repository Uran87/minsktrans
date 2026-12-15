/**
 * Снимает официальные треки всех маршрутов с minsktrans.by и сохраняет
 * их в JSON для офлайн-импорта на проде (job import-tracks).
 *
 * Запуск (нужен доступ к minsktrans.by):
 *   npm run tracks:snapshot
 *   npm run tracks:snapshot -- /path/to/route-tracks.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fetchRouteList, fetchTrack } from '../server/lookout.js';
import { simplifyLine } from '../server/geometry.js';

const outFile = path.resolve(process.argv[2] || 'server/data/route-tracks.json');
const types = ['bus', 'trolleybus', 'tram'];
const routes = {};

let saved = 0;
let failed = 0;

for (const mtype of types) {
  let list = [];

  try {
    list = await fetchRouteList(mtype);
  } catch (error) {
    console.error(`[snapshot] ${mtype}: не удалось получить список маршрутов: ${error.message}`);
    continue;
  }

  console.log(`[snapshot] ${mtype}: маршрутов ${list.length}`);

  for (const route of list) {
    try {
      const track = await fetchTrack(mtype, route.numl);

      if (!track) {
        failed += 1;
        console.warn(`[snapshot] ${mtype}:${route.numl}: трек не найден`);
      } else {
        const line = simplifyLine(track.line, 6);
        if (line.length < 2) {
          failed += 1;
          console.warn(`[snapshot] ${mtype}:${route.numl}: слишком короткая линия`);
        } else {
          routes[`${mtype}:${route.numl}`] = {
            mtype,
            numl: route.numl,
            name: route.name || '',
            line,
          };
          saved += 1;
        }
      }
    } catch (error) {
      failed += 1;
      console.warn(`[snapshot] ${mtype}:${route.numl}: ${error.message}`);
    }

    if ((saved + failed) % 25 === 0) {
      console.log(`[snapshot] обработано ${saved + failed}, сохранено ${saved}, ошибок ${failed}`);
    }
  }
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), routes }));

const sizeKb = Math.round(fs.statSync(outFile).size / 1024);
console.log(
  `[snapshot] готово: маршрутов ${saved}, ошибок ${failed}, файл ${outFile} (${sizeKb} КБ)`,
);
