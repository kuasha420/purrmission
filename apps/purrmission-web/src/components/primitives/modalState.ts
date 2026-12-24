type ModalStateListener = (hasOpenModal: boolean) => void;

let openModalCount = 0;
const listeners = new Set<ModalStateListener>();

function emit(): void {
  const open = hasOpenModalDialog();
  for (const listener of listeners) {
    listener(open);
  }
}

export function registerOpenModal(): () => void {
  openModalCount += 1;
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openModalCount = Math.max(0, openModalCount - 1);
    emit();
  };
}

export function hasOpenModalDialog(): boolean {
  if (openModalCount > 0) {
    return true;
  }
  if (typeof document !== 'undefined') {
    try {
      return document.querySelector('dialog:modal') !== null;
    } catch {
      return false;
    }
  }
  return false;
}

export function subscribeModalState(listener: ModalStateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
