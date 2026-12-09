/**
 * A float32 read into a double keeps its binary tail (21.3 → 21.299999237060547).
 * Report the shortest decimal that rounds to the same float32; nine significant digits always suffice.
 */
export function float32Decimal(value: number): number {
  for (let digits = 1; digits <= 9; digits++) {
    const text = Number(value.toPrecision(digits));
    if (Math.fround(text) === value) return text;
  }
  return value;
}

/** The same rule as a Function-node snippet. */
export const FLOAT32_DECIMAL = 'const float32Decimal=value=>{for(let digits=1;digits<=9;digits++){const text=Number(value.toPrecision(digits));if(Math.fround(text)===value)return text;}return value;};';
