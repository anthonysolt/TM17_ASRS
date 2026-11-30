import { BODY_LIMITS, getClientIp, HttpError, readJson, serverError } from '@/lib/api/http';

function jsonRequest(body, headers = {}) {
  return new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

describe('readJson', () => {
  test('parses a body within the limit', async () => {
    await expect(readJson(jsonRequest('{"a":1}'), { maxBytes: 100 })).resolves.toEqual({ a: 1 });
  });

  test('rejects a body larger than the limit with 413', async () => {
    const error = await readJson(jsonRequest(JSON.stringify({ a: 'x'.repeat(200) })), { maxBytes: 100 })
      .catch((err) => err);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(413);
  });

  test('rejects early from an oversized Content-Length header', async () => {
    const request = jsonRequest('{}', { 'content-length': '5000000' });
    await expect(readJson(request, { maxBytes: 100 })).rejects.toMatchObject({ status: 413 });
  });

  test('rejects malformed JSON with 400', async () => {
    await expect(readJson(jsonRequest('{oops'))).rejects.toMatchObject({ status: 400 });
  });

  test.each(['null', '[1,2]', '"text"', '42'])('rejects the non-object body %s with 400', async (body) => {
    await expect(readJson(jsonRequest(body))).rejects.toMatchObject({ status: 400, message: 'Request body must be a JSON object' });
    await expect(readJson(jsonRequest(body), { allowNonObject: true })).resolves.toEqual(JSON.parse(body));
  });

  test('stops reading a chunked upload (no Content-Length) once it passes the limit', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(97); // 64 KB of "a"
    const stream = new ReadableStream({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) controller.close(); // 64 MB if read to the end
        else controller.enqueue(chunk);
      },
    });
    const request = new Request('http://localhost/api/x', { method: 'POST', body: stream, duplex: 'half' });
    expect(request.headers.get('content-length')).toBeNull();

    await expect(readJson(request, { maxBytes: 256 * 1024 })).rejects.toMatchObject({ status: 413 });
    // Only about limit / chunk size chunks were read, not the whole upload.
    expect(pulled).toBeLessThan(10);
  });

  test('body limits are ordered from small to large', () => {
    expect(BODY_LIMITS.small).toBeLessThan(BODY_LIMITS.auth);
    expect(BODY_LIMITS.auth).toBeLessThan(BODY_LIMITS.default);
    expect(BODY_LIMITS.profile).toBeGreaterThan(1_400_000); // a ~1 MB picture as base64
    expect(BODY_LIMITS.import).toBe(10 * 1024 * 1024);
  });
});

describe('serverError', () => {
  test('hides the internal error message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = serverError('/api/x', new Error('relation "secret_table" does not exist'), 'Failed');
    spy.mockRestore();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed' });
  });

  test('passes an HttpError through with its status and message', async () => {
    const response = serverError('/api/x', new HttpError(400, 'Form title is required'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Form title is required' });
  });
});

describe('getClientIp', () => {
  afterEach(() => vi.unstubAllEnvs());
  const request = (xff) => new Request('http://localhost/', { headers: xff ? { 'x-forwarded-for': xff } : {} });

  test('uses the address added by the load balancer, not client-supplied entries', () => {
    // A client can send its own X-Forwarded-For; the ALB appends the real address.
    expect(getClientIp(request('1.1.1.1, 203.0.113.9'))).toBe('203.0.113.9');
  });

  test('counts TRUSTED_PROXY_COUNT hops from the right (CloudFront + ALB)', () => {
    vi.stubEnv('TRUSTED_PROXY_COUNT', '2');
    expect(getClientIp(request('1.1.1.1, 203.0.113.9, 130.176.0.5'))).toBe('203.0.113.9');
  });

  test('falls back when there is no forwarding header', () => {
    expect(getClientIp(request(null))).toBe('unknown');
  });

  test('never trusts X-Real-IP, which clients can set', () => {
    const req = new Request('http://localhost/', { headers: { 'x-real-ip': '9.9.9.9' } });
    expect(getClientIp(req)).toBe('unknown');
  });

  test('TRUSTED_PROXY_COUNT=0 puts every client in one bucket', () => {
    vi.stubEnv('TRUSTED_PROXY_COUNT', '0');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getClientIp(request('1.1.1.1, 2.2.2.2'))).toBe('direct');
    spy.mockRestore();
  });

  test('uses the leftmost entry when a request skipped a proxy', () => {
    vi.stubEnv('TRUSTED_PROXY_COUNT', '2');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Only the ALB added an entry (CloudFront was bypassed): it is still proxy-added.
    expect(getClientIp(request('203.0.113.9'))).toBe('203.0.113.9');
    spy.mockRestore();
  });
});
