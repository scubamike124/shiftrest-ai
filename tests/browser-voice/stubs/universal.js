// Stand-in for every npm package that is NOT installed for this harness (three, stripe, the
// TanStack Start server pieces...). Any import resolves to one callable Proxy that returns
// itself for every property / call, so module evaluation never throws. It is not thenable
// (awaiting it resolves at once) and renders nothing as a React component.
function Stub() {
  return null;
}
const proxy = new Proxy(Stub, {
  get(target, key) {
    if (key === "then" || key === "$$typeof" || key === "displayName") return undefined;
    if (key === "__esModule") return true;
    if (key === "prototype") return target.prototype;
    if (key === Symbol.toPrimitive) return () => "";
    if (key === Symbol.iterator) return undefined;
    if (key === "toString" || key === "valueOf") return () => "";
    return proxy;
  },
  apply() {
    return proxy;
  },
  construct() {
    return {};
  },
});
export default proxy;
