// The native selector and the sidebar share the same workspace selection.
let state = { ids: [] as string[], selected: "", disabled: true };
const listeners = new Set<() => void>();
export const librarySnapshot = () => state;
export function watchLibrary(f: () => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}
export function syncLibrary(selector: HTMLSelectElement) {
  const ids = Array.from(selector.options, (o) => o.value);
  if (
    state.disabled === selector.disabled &&
    state.selected === selector.value &&
    ids.length === state.ids.length &&
    ids.every((v, i) => v === state.ids[i])
  )
    return;
  state = { ids, disabled: selector.disabled, selected: selector.value };
  listeners.forEach((f) => f());
}
export function openWorld(id: string) {
  const select = document.querySelector<HTMLSelectElement>("#world-select");
  if (!select || select.disabled || select.value === id) return;
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
