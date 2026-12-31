/** Canonical exact decimal string (no leading +, no trailing fractional zeros). */
export type ExactCount = string;

export interface ScaledDecimal {
  scaled: bigint;
  scale: number;
}

function trimFracZeros(digits: string): string {
  return digits.replace(/0+$/, "");
}

function pow10(exp: number): bigint {
  return 10n ** BigInt(exp);
}

/** Parse a finite number, bigint, or canonical decimal string into scaled BigInt form. */
export function parseExact(value: number | bigint | string): ScaledDecimal {
  if (typeof value === "bigint") return { scaled: value, scale: 0 };

  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("usage count overflow");
    if (Object.is(value, -0)) return { scaled: 0n, scale: 0 };
    if (Number.isInteger(value)) return { scaled: BigInt(value), scale: 0 };
    return parseExact(value.toString());
  }

  const raw = value.trim();
  if (!raw) throw new RangeError("empty exact count");

  let sign = 1n;
  let body = raw;
  const lead = body[0];
  if (lead === "+" || lead === "-") {
    if (lead === "-") sign = -1n;
    body = body.slice(1);
  }

  let mantissa = body;
  let exp = 0;
  const expMatch = /^([0-9]*\.?[0-9]*)[eE]([+-]?\d+)$/.exec(body);
  if (expMatch) {
    mantissa = expMatch[1]!;
    exp = Number(expMatch[2]);
  }
  if (!mantissa || mantissa === ".") throw new RangeError("invalid exact count");

  const dot = mantissa.indexOf(".");
  let intDigits: string;
  let fracDigits: string;
  if (dot < 0) {
    intDigits = mantissa;
    fracDigits = "";
  } else {
    intDigits = mantissa.slice(0, dot) || "0";
    fracDigits = mantissa.slice(dot + 1);
  }
  if (!/^\d+$/.test(intDigits) || (fracDigits !== "" && !/^\d+$/.test(fracDigits))) {
    throw new RangeError("invalid exact count");
  }

  let scale = fracDigits.length - exp;
  let digits = intDigits + fracDigits;
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  digits = digits.replace(/^0+(?=\d)/, "");
  if (scale > 0) {
    const trimmed = trimFracZeros(digits.slice(-scale) || "");
    const kept = scale - ((digits.slice(-scale) || "").length - trimmed.length);
    digits = (digits.slice(0, Math.max(0, digits.length - scale)) + trimmed) || "0";
    scale = kept;
    if (scale === 0) digits = digits.replace(/^0+(?=\d)/, "") || "0";
  }
  if (digits === "0") return { scaled: 0n, scale: 0 };
  return { scaled: sign * BigInt(digits), scale };
}

function emitExact(scaled: bigint, scale: number): ExactCount {
  if (scaled === 0n) return "0";
  const neg = scaled < 0n;
  let digits = (neg ? -scaled : scaled).toString();
  let s = scale;
  if (s > 0) {
    if (digits.length <= s) digits = digits.padStart(s + 1, "0");
    const frac = trimFracZeros(digits.slice(-s));
    const intPart = digits.slice(0, digits.length - s) || "0";
    s = frac.length;
    digits = s === 0 ? intPart : `${intPart}.${frac}`;
  }
  return `${neg ? "-" : ""}${digits}`;
}

/** Exact decimal addition that never rounds through IEEE-754. */
export function addExact(a: number | bigint | string, b: number | bigint | string): ExactCount {
  const pa = parseExact(a);
  const pb = parseExact(b);
  const scale = Math.max(pa.scale, pb.scale);
  const scaled = pa.scaled * pow10(scale - pa.scale) + pb.scaled * pow10(scale - pb.scale);
  return emitExact(scaled, scale);
}

/** Locale-aware display for an exact count; never converts fractional text through Number/BigInt. */
export function formatExactCount(value: number | string, locale: string): string {
  const exact = typeof value === "string" ? value : addExact(value, 0);
  const neg = exact.startsWith("-");
  const body = neg ? exact.slice(1) : exact;
  const dot = body.indexOf(".");
  const intDigits = dot < 0 ? body : body.slice(0, dot);
  const fracDigits = dot < 0 ? "" : body.slice(dot + 1);
  const formattedInt = new Intl.NumberFormat(locale).format(BigInt(intDigits || "0"));
  if (!fracDigits) return neg ? `-${formattedInt}` : formattedInt;
  const decimal = new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === "decimal")?.value ?? ".";
  return `${neg ? "-" : ""}${formattedInt}${decimal}${fracDigits}`;
}
