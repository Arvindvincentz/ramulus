// Minimal client UI selection state for the Spec destination.
import { create } from "zustand";

export type SpecScopeFilter = "all" | "project" | "global";
export type SpecStatusFilter = "active" | "archived";

interface SpecUiState {
  specId: string | null;
  fileRelPath: string | null;
  workingCopyWorkspaceId: string | null;
  scopeFilter: SpecScopeFilter;
  statusFilter: SpecStatusFilter;
  query: string;

  selectSpec: (specId: string | null, relPath?: string | null) => void;
  selectFile: (relPath: string | null) => void;
  setWorkingCopy: (workspaceId: string | null) => void;
  setScopeFilter: (scope: SpecScopeFilter) => void;
  setStatusFilter: (status: SpecStatusFilter) => void;
  setQuery: (q: string) => void;
}

export const useSpecUi = create<SpecUiState>((set) => ({
  specId: null,
  fileRelPath: null,
  workingCopyWorkspaceId: null,
  scopeFilter: "all",
  statusFilter: "active",
  query: "",

  selectSpec: (specId, relPath) =>
    set({
      specId,
      fileRelPath: relPath ?? null,
      workingCopyWorkspaceId: null,
    }),
  selectFile: (fileRelPath) => set({ fileRelPath }),
  setWorkingCopy: (workingCopyWorkspaceId) => set({ workingCopyWorkspaceId }),
  setScopeFilter: (scopeFilter) => set({ scopeFilter }),
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  setQuery: (query) => set({ query }),
}));
