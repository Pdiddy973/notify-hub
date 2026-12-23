import { createContext, useContext, useEffect, useId } from 'react';

// Ids of the forms on the Settings page that hold unsaved changes.
export const UnsavedContext = createContext<Set<string>>(new Set());

// While dirty is true, leaving the section asks first.
export function useUnsaved(dirty: boolean) {
  const unsaved = useContext(UnsavedContext);
  const id = useId();
  useEffect(() => {
    if (!dirty) return;
    unsaved.add(id);
    return () => void unsaved.delete(id);
  }, [unsaved, id, dirty]);
}
