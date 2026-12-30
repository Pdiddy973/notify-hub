import type { RouteInfo, SourceRoutesRequest } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { keys, useMutes } from '../../lib/queries';
import { planRules, readPlan, type SourcePlan } from '../../lib/routing';

// The rules of one source as a plan, and how to save a changed one.
export function useSourcePlan(sourceId: string, rules: RouteInfo[]) {
  const queryClient = useQueryClient();
  const mutes = useMutes();
  const save = useMutation({
    mutationFn: (body: SourceRoutesRequest) =>
      api<RouteInfo[]>(`/sources/${encodeURIComponent(sourceId)}/routes`, { method: 'PUT', body }),
    onSuccess: (saved) => queryClient.setQueryData(keys.routes, saved),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: keys.routes });
      void queryClient.invalidateQueries({ queryKey: keys.mutes });
    },
  });
  const plan = readPlan(rules, sourceId);
  const mutedRules = new Set(
    (mutes.data ?? []).flatMap((mute) => (mute.scope === 'route' ? [Number(mute.target)] : [])),
  );
  const store = async (next: SourcePlan) => {
    if (!mutes.data) throw new Error('The mutes are still loading; try again in a moment');
    return save.mutateAsync(planRules(next, rules, sourceId, mutedRules));
  };
  return {
    plan,
    mutedRules,
    // Saving needs the mutes, since they decide which events may share a rule.
    busy: save.isPending || !mutes.data,
    error: save.error ?? mutes.error,
    store,
    change: (changes: Partial<SourcePlan>) => void store({ ...plan, ...changes }).catch(() => {}),
  };
}

export type SourcePlanState = ReturnType<typeof useSourcePlan>;
