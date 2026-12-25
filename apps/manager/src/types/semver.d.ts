/** semver 没有自带类型，这里只声明用到的部分。 */
declare module 'semver' {
  const semver: {
    maxSatisfying(versions: string[], range: string): string | null;
  };
  export default semver;
}
