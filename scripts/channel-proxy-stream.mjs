import { spawn } from 'node:child_process';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_HEADERS = 65536;

/** Opt-in streaming; cancelling the response body also stops curl and its decoders. */
export function executeStreamingProxy(args, { input, method, signal, timeoutMs, idleTimeoutMs }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let child, controller, decoder, decoders = [], headerBuffer = Buffer.alloc(0);
    let ready = false, stopped = false, noBody = false, idleTimer, totalTimer, bytes = 0, encodedBytes = 0;
    let curlDone = false, decoderDone = true;
    const clean = () => {
      clearTimeout(idleTimer); clearTimeout(totalTimer);
      signal?.removeEventListener('abort', abort);
    };
    const stop = () => {
      if (stopped) return;
      stopped = true; clean(); child?.kill();
      for (const item of decoders) item.destroy();
    };
    const fail = error => {
      if (stopped) return;
      stop();
      if (ready) controller.error(error);
      else reject(error);
    };
    const abort = () => fail(signal.reason || new Error('固定代理请求已取消'));
    const body = new ReadableStream({ start(value) { controller = value; }, cancel: stop });
    const armIdle = () => {
      clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) idleTimer = setTimeout(() => fail(new Error('固定代理流连续无数据，已取消连接')), idleTimeoutMs);
    };
    const deliver = chunk => {
      if (stopped) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) { fail(new Error('固定代理响应超过读取上限')); return; }
      if (!noBody && chunk.length) controller.enqueue(new Uint8Array(chunk));
    };
    const feed = chunk => {
      encodedBytes += chunk.length;
      if (encodedBytes > MAX_BYTES) { fail(new Error('固定代理响应超过读取上限')); return; }
      if (decoder) decoder.write(chunk);
      else deliver(chunk);
    };
    const finish = () => { if (!stopped && curlDone && decoderDone) { stopped = true; clean(); controller.close(); } };
    try {
      // Never use a shell, disable TLS checks, retry or bypass the configured proxy.
      child = spawn('curl', [...args, '--no-buffer'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.stdin.on('error', () => {});
      child.stderr.on('data', () => {});
      child.on('error', () => fail(new Error('固定代理 curl 启动或传输失败，已阻止直连')));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      totalTimer = setTimeout(() => fail(new Error('固定代理请求达到总等待上限')), timeoutMs);
      armIdle();
      child.stdout.on('data', chunk => {
        if (stopped) return;
        armIdle();
        if (ready) { feed(chunk); return; }
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        for (;;) {
          const end = headerBuffer.indexOf('\r\n\r\n');
          if (end < 0) { if (headerBuffer.length > MAX_HEADERS) fail(new Error('固定代理响应头无效或过大')); return; }
          if (end > MAX_HEADERS) { fail(new Error('固定代理响应头超过读取上限')); return; }
          const lines = headerBuffer.subarray(0, end).toString('latin1').split('\r\n');
          const status = lines.shift().match(/^HTTP\/[\d.]+\s+(\d{3})(?:\s|$)/);
          if (!status) { fail(new Error('固定代理返回了无效的 HTTP 状态')); return; }
          headerBuffer = headerBuffer.subarray(end + 4);
          const code = Number(status[1]);
          if (code >= 100 && code < 200) continue;
          try {
            const resultHeaders = new Headers();
            for (const line of lines) {
              const colon = line.indexOf(':');
              if (colon < 1) throw new Error('invalid header');
              resultHeaders.append(line.slice(0, colon), line.slice(colon + 1).trim());
            }
            noBody = method === 'HEAD' || [204, 205, 304].includes(code);
            const encoding = resultHeaders.get('content-encoding') || 'identity';
            const factories = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };
            if (!noBody) decoders = encoding.split(',').reverse().map(value => value.trim().toLowerCase()).filter(value => value !== 'identity').map(value => {
              if (!factories[value]) throw new Error('unsupported compression');
              return factories[value]();
            });
            for (let index = 0; index < decoders.length; index++) {
              decoders[index].on('error', () => fail(new Error('固定代理响应解压失败')));
              if (index > 0) decoders[index - 1].pipe(decoders[index]);
            }
            decoder = decoders[0];
            if (decoder) {
              decoderDone = false;
              decoders.at(-1).on('data', deliver);
              decoders.at(-1).on('end', () => { decoderDone = true; finish(); });
            }
            for (const name of ['content-encoding', 'content-length', 'transfer-encoding']) resultHeaders.delete(name);
            const response = new Response(noBody ? null : body, { status: code, headers: resultHeaders });
            ready = true; resolve(response);
            feed(headerBuffer); headerBuffer = null;
          } catch { fail(new Error('固定代理返回了无效的 HTTP 响应头或压缩格式')); }
          return;
        }
      });
      child.on('close', code => {
        if (stopped) return;
        if (code !== 0) { fail(new Error(`固定代理请求失败（curl ${Number.isInteger(code) ? code : 'interrupted'}），已阻止直连`)); return; }
        if (!ready) { fail(new Error('固定代理没有返回完整的 HTTP 响应头')); return; }
        curlDone = true;
        if (decoder) decoder.end();
        finish();
      });
      child.stdin.end(input ?? undefined);
    } catch { fail(new Error('固定代理 curl 启动或传输失败，已阻止直连')); }
  });
}
