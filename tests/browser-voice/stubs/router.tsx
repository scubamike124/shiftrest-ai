// Stand-in for @tanstack/react-router: just enough for one route component to mount.
import * as React from "react";
export function createFileRoute(id: string) {
  return (options: Record<string, unknown>) => ({ id, options });
}
export const createLazyFileRoute = createFileRoute;
export function Link(props: Record<string, unknown> & { to?: string; children?: React.ReactNode }) {
  const { to, children, ...rest } = props;
  const safe: Record<string, unknown> = {};
  for (const k of ["className", "aria-label", "title", "id", "role"]) if (k in rest) safe[k] = rest[k];
  return (
    <a href={typeof to === "string" ? "#" + to : "#"} {...safe} onClick={(e) => e.preventDefault()}>
      {children}
    </a>
  );
}
export function useNavigate() {
  return async () => undefined;
}
export function useSearch() {
  const p = new URLSearchParams(window.location.search);
  const o: Record<string, string> = {};
  p.forEach((v, k) => (o[k] = v));
  return o;
}
export function useRouter() {
  return { navigate: async () => undefined, invalidate: async () => undefined, state: { location: window.location } };
}
export function useLocation() {
  return { pathname: window.location.pathname, search: {}, href: window.location.href };
}
export function useRouterState() {
  return { location: { pathname: window.location.pathname } };
}
export function useParams() {
  return {};
}
export function redirect(x: unknown) {
  return x;
}
export function Outlet() {
  return null;
}
export function notFound() {
  return new Error("not found");
}
