/** A stand-in for `src/state/store.tsx` in the page render test: serves whatever `state.data` is. */
/* eslint-disable @typescript-eslint/no-explicit-any */
export const state: { data: any } = { data: null };

export const useData = () => ({
  data: state.data,
  saveNutritionDay: async () => undefined,
  saveNutritionSettings: async () => undefined,
  importNutrition: async () => ({ days: 0, weights: 0, burned: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, from: null, to: null }),
});
export const useNutrition = () => ({ days: state.data?.nutrition ?? [], settings: state.data?.nutrition_settings ?? null });
export const useSessions = () => state.data?.sessions ?? [];
