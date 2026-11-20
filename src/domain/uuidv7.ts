import { randomBytes } from "node:crypto";

/**
 * RFC 9562 UUIDv7。person_id / session_id 等主键必须用它——
 * 时间有序便于索引，且永远不能由手机号、学号等业务字段推导。
 */
export function uuidv7(now: number = Date.now(), random: Uint8Array = randomBytes(10)): string {
  if (random.length < 10) throw new Error("uuidv7 needs 10 random bytes");

  const bytes = new Uint8Array(16);
  const timestamp = BigInt(now);
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((timestamp >> BigInt(8 * (5 - i))) & 0xffn);
  }

  bytes[6] = (random[0]! & 0x0f) | 0x70; // version 7
  bytes[7] = random[1]!;
  bytes[8] = (random[2]! & 0x3f) | 0x80; // variant 10xx
  bytes[9] = random[3]!;
  bytes[10] = random[4]!;
  bytes[11] = random[5]!;
  bytes[12] = random[6]!;
  bytes[13] = random[7]!;
  bytes[14] = random[8]!;
  bytes[15] = random[9]!;

  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function uuidVersion(value: string): number | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return Number.parseInt(value[14]!, 16);
}
