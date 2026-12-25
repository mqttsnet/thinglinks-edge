/** 实例镜像版本的比较和默认选择。标签形如 5.0.7-24-minimal，第一段是 Node-RED 版本，第二段是 Node.js 版本。 */
function parts(tag: string): number[] {
  return [...tag.matchAll(/\d+/g)].map((match) => Number(match[0]));
}

/** 正数表示 a 比 b 新 */
export function compareImageTags(a: string, b: string): number {
  const left = parts(a), right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 新的在前 */
export function sortImageTags<T extends { tag: string }>(images: T[]): T[] {
  return [...images].sort((a, b) => compareImageTags(b.tag, a.tag));
}

/** 默认选比当前更新的最高版本；没有更新的就不选，降级必须由用户自己选 */
export function defaultUpgradeTag(images: Array<{ tag: string; present: boolean }>, current: string): string | null {
  return sortImageTags(images).find((image) => image.present && compareImageTags(image.tag, current) > 0)?.tag ?? null;
}
