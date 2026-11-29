import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { getFileIdentity } from './fileIdentity';
import { useNavigation } from './NavigationContext';

/** Retain small controls in this page only; never write browser storage. */
export function useFileViewState<T>(result: object, view: string, name: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const { viewStates, intent, revision, isCurrentRevision, isFileCurrent } = useNavigation();
  const file = getFileIdentity(result);
  const key = `${file.fileKey}:${file.fileRevision}:${view}`;
  const live = isFileCurrent(file);
  const activeKey = useRef(key);
  const mounted = useRef(true);
  activeKey.current = key;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const read = useCallback((): T => {
    const state = live ? viewStates.get(key) : undefined;
    return state && name in state ? state[name] as T : initial;
  }, [viewStates, key, name, initial, live]);
  const [value, setValue] = useState(read);
  const valueRef = useRef(value);
  useLayoutEffect(() => {
    const next = read();
    valueRef.current = next;
    setValue(next);
  // Initial values may be arrays; only identity/return transactions reload state.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision, live, intent?.restoring ? intent.id : undefined]);
  const set = useCallback<Dispatch<SetStateAction<T>>>((action) => {
    if (!mounted.current || activeKey.current !== key || !isCurrentRevision(revision) || !isFileCurrent(file)) return;
    const next = typeof action === 'function' ? (action as (previous: T) => T)(valueRef.current) : action;
    valueRef.current = next;
    viewStates.set(key, { ...viewStates.get(key), [name]: next });
    setValue(next);
  }, [viewStates, key, name, revision, isCurrentRevision, isFileCurrent, file]);
  return [value, set];
}

export function useFileViewPosition(result: object, view: string, ref: RefObject<HTMLDivElement | null>): void {
  const { viewStates, intent, revision, isCurrentRevision, isFileCurrent } = useNavigation();
  const restorationId = intent?.restoring ? intent.id : undefined;
  const file = getFileIdentity(result);
  const key = `${file.fileKey}:${file.fileRevision}:${view}`;
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const elements = () => [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
    const capture = () => {
      if (!isCurrentRevision(revision) || !isFileCurrent(file)) return;
      // Inactive independent sessions stay mounted to retain resources and controls.
      // Their reading positions must not follow another session's window scroll.
      if (root.closest('[hidden]')) return;
      const nodes = elements();
      const scroll = nodes.flatMap((node, index) => node.scrollTop || node.scrollLeft
        ? [{ index, className: node.classList[0],
          classIndex: nodes.filter(other => other.classList[0] === node.classList[0]).indexOf(node),
          top: node.scrollTop, left: node.scrollLeft }] : []);
      viewStates.set(key, { ...viewStates.get(key), position: {
        scroll, focus: nodes.indexOf(document.activeElement as HTMLElement), x: window.scrollX, y: window.scrollY,
      } });
    };
    const position = (isFileCurrent(file) ? viewStates.get(key)?.position : undefined) as { scroll: { index: number; className?: string; classIndex: number; top: number; left: number }[]; focus: number; x: number; y: number } | undefined;
    if (position) {
      const nodes = elements();
      // Ant Design resets scroll in its own effects when table data changes.
      // Restore after those effects; class-relative offsets survive row changes.
      position.scroll.forEach(item => {
        const node = item.className ? nodes.filter(other => other.classList[0] === item.className)[item.classIndex] : nodes[item.index];
        if (node) { node.scrollTop = item.top; node.scrollLeft = item.left; }
      });
      nodes[position.focus]?.focus({ preventScroll: true });
      if (window.scrollX !== position.x || window.scrollY !== position.y) window.scrollTo(position.x, position.y);
    }
    root.addEventListener('scroll', capture, true);
    root.addEventListener('focusin', capture);
    window.addEventListener('scroll', capture);
    return () => {
      root.removeEventListener('scroll', capture, true);
      root.removeEventListener('focusin', capture);
      window.removeEventListener('scroll', capture);
    };
  }, [key, ref, viewStates, restorationId, revision, file, isCurrentRevision, isFileCurrent]);
}
