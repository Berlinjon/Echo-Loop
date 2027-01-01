/**
 * 常量时间 Bearer Token 鉴权模块。
 *
 * 先对输入与预期令牌各自做 SHA-256 摘要，再通过 `crypto.subtle.timingSafeEqual`
 * 比较定长哈希，避免因长度差异或逐字节短路引入时序侧信道。
 */

const TEXT_ENCODER = new TextEncoder();

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !match[1]) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export async function verifyProxyAccessToken(
  request: Request,
  expectedToken: string | undefined,
): Promise<boolean> {
  const expected = expectedToken?.trim() ?? "";
  if (expected.length === 0) {
    return false;
  }
  const provided = extractBearerToken(request);
  if (!provided) {
    return false;
  }

  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(provided)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(expected)),
  ]);

  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}
