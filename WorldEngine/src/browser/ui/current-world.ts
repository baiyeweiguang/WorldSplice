let current = "";
const listeners = new Set<() => void>();
export const currentWorld = () => current;
export function watchCurrentWorld(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setCurrentWorld(id: string) {
  if (current === id) return;
  current = id;
  listeners.forEach(listener => listener());
}
