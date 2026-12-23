/**
 * Общие ограничения на чтение ответов внешних сервисов.
 *
 * Важно читать тело потоково и обрываться при превышении лимита:
 * проверка длины после response.arrayBuffer()/text() от OOM не защищает.
 */
export const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
export const MAX_TILE_BYTES = 4 * 1024 * 1024;

export async function readBodyLimited(response, limitBytes = MAX_UPSTREAM_BYTES) {
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > limitBytes) {
        try {
          await reader.cancel();
        } catch {
          // Соединение уже могло закрыться — не маскируем исходную ошибку.
        }
        const error = new Error('upstream response too large');
        error.code = 'BODY_TOO_LARGE';
        throw error;
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader уже закрыт после cancel/ошибки
    }
  }

  return Buffer.concat(chunks, total);
}

export function mediaType(contentType) {
  return String(contentType || '').split(';', 1)[0].trim().toLowerCase();
}

export function isJsonContentType(contentType) {
  const type = mediaType(contentType);
  return type === 'application/json' || type === 'text/json' || type.endsWith('+json');
}

export function isImageContentType(contentType) {
  return mediaType(contentType).startsWith('image/');
}

/**
 * maps.by при ошибке (неверный ключ, кривые координаты) отдаёт HTML
 * с Content-Type: image/png и кодом 200. Поэтому ориентируемся на сигнатуру
 * файла, а не только на заголовок.
 */
export function detectImageType(buffer) {
  if (!buffer || buffer.length < 12) return '';

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const gif = buffer.subarray(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') {
    return 'image/gif';
  }
  return '';
}
