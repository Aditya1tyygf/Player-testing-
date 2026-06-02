import { NextRequest } from 'next/server';

const REFERER = 'https://appx-play.akamai.net.in/';
const ORIGIN  = 'https://appx-play.akamai.net.in';

/**
 * XOR-decrypt the first 28 bytes of the video buffer.
 * enc_type === "1": buf[i] ^= (i < key.length ? key.charCodeAt(i) : i)
 */
function decrypt28(buf: Buffer, key: string): void {
  for (let i = 0; i < 28; i++) {
    buf[i] ^= i < key.length ? key.charCodeAt(i) : i;
  }
}

/**
 * GET /api/proxy?url=ENCODED_VIDEO_URL&key=BASE64_KEY
 *
 * - url: fully encodeURIComponent-encoded stream URL
 * - key: raw base64 key from streams[] (e.g. "MjA3NTI4NQ==")
 *
 * Fetches the video from the CDN with the required Referer/Origin headers,
 * decrypts the first 28 bytes, and streams the rest to the client.
 * Supports Range requests for seeking.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const encodedUrl = searchParams.get('url');
  const key = searchParams.get('key');

  if (!encodedUrl) {
    return new Response('Missing url param', { status: 400 });
  }
  if (!key) {
    return new Response('Missing key param', { status: 400 });
  }

  // Decode the video URL
  let videoUrl: string;
  try {
    videoUrl = decodeURIComponent(encodedUrl);
  } catch {
    return new Response('Invalid url encoding', { status: 400 });
  }

  // Decode the base64 key to get the actual key string
  // e.g. "MjA3NTI4NQ==" → "2075285"
  let decodedKey: string;
  try {
    decodedKey = Buffer.from(key, 'base64').toString('utf-8');
  } catch {
    decodedKey = key;
  }

  const clientRange = request.headers.get('range') || 'bytes=0-';

  // Determine the Host header from the video URL
  let hostHeader: string;
  try {
    hostHeader = new URL(videoUrl).hostname;
  } catch {
    hostHeader = 'static-trans-v1.appx.co.in';
  }

  try {
    const upstreamResponse = await fetch(videoUrl, {
      method: 'GET',
      headers: {
        Referer: REFERER,
        Origin: ORIGIN,
        Host: hostHeader,
        Range: clientRange,
        'User-Agent': 'Mozilla/5.0 (Android)',
      },
      // @ts-ignore — Node fetch supports cache: 'no-store'
      cache: 'no-store',
    });

    if (upstreamResponse.status === 403) {
      return new Response('Origin blocked by CDN', { status: 403 });
    }

    if (!upstreamResponse.ok && upstreamResponse.status !== 206) {
      return new Response(`Upstream error: ${upstreamResponse.status}`, {
        status: upstreamResponse.status,
      });
    }

    const responseHeaders: Record<string, string> = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
    };

    const contentRange = upstreamResponse.headers.get('content-range');
    if (contentRange) responseHeaders['Content-Range'] = contentRange;

    const contentLength = upstreamResponse.headers.get('content-length');
    if (contentLength) responseHeaders['Content-Length'] = contentLength;

    // For range requests that are NOT the initial bytes=0- request,
    // stream directly without decryption (first 28 bytes already served)
    const isInitialRequest = clientRange.startsWith('bytes=0');

    if (!isInitialRequest) {
      // Pass through directly — decryption only needed for first 28 bytes
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers: responseHeaders,
      });
    }

    // For the initial request: buffer until we have 28 bytes, decrypt, then stream rest
    if (!upstreamResponse.body) {
      return new Response('No response body from upstream', { status: 502 });
    }

    const reader = upstreamResponse.body.getReader();

    const stream = new ReadableStream({
      async start(controller) {
        let headerBuffer = new Uint8Array(0);
        let headerDone = false;

        try {
          while (true) {
            const { done, value } = await reader.read();

            if (done) {
              controller.close();
              break;
            }

            if (!headerDone) {
              // Accumulate until we have at least 28 bytes
              const combined = new Uint8Array(headerBuffer.length + value.length);
              combined.set(headerBuffer);
              combined.set(value, headerBuffer.length);
              headerBuffer = combined;

              if (headerBuffer.length >= 28) {
                // Decrypt first 28 bytes
                const mutableBuf = Buffer.from(headerBuffer);
                decrypt28(mutableBuf, decodedKey);
                controller.enqueue(new Uint8Array(mutableBuf));
                headerDone = true;
                headerBuffer = new Uint8Array(0);
              }
              // else: keep buffering
            } else {
              controller.enqueue(value);
            }
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        reader.cancel();
      },
    });

    return new Response(stream, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('[/api/proxy] Error:', message);
    return new Response(`Proxy error: ${message}`, { status: 502 });
  }
}
