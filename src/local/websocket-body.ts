/** Kept in its own module so a test spy intercepts every call; same-module references bypass it. */
export function bufferToBody(
  raw: Buffer | ArrayBuffer | Buffer[],
  isBinary: boolean
): { body: string; isBase64Encoded: boolean } {
  const buf: Buffer = Array.isArray(raw)
    ? Buffer.concat(raw)
    : Buffer.isBuffer(raw)
      ? raw
      : Buffer.from(raw);
  if (isBinary) {
    return { body: buf.toString('base64'), isBase64Encoded: true };
  }
  return { body: buf.toString('utf-8'), isBase64Encoded: false };
}
