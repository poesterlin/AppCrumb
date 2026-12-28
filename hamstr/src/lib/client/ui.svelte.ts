// The shell's client state: toasts and menus come from the design system,
// the uninstall dialog is the shell's own.
export * from "@hamstr/ui/state.svelte.ts";

// Uninstalling: any page asks, the shell's dialog (in the layout) confirms.
export const uninstallState = $state({ app: null });
export const askUninstall = (app) => (uninstallState.app = app);

// Where an app runs (normal or extra secure). The layout's dialog asks and moves it.
export const modeState = $state({ app: null });
export const askMode = (app) => (modeState.app = app);

// Backups: restoring one into an item, or importing one as a new item. The
// layout's dialog asks for the file and confirms.
export const restoreState = $state({ crumb: null, app: null });
export const askRestore = (crumb, app) => Object.assign(restoreState, { crumb, app });
export const askImport = (app) => Object.assign(restoreState, { crumb: null, app });

// Resetting an item: wiping its data and starting it empty. The layout's dialog
// confirms.
export const resetState = $state({ crumb: null, app: null });
export const askReset = (crumb, app) => Object.assign(resetState, { crumb, app });

// Managing an item's data: download, back up, restore, reset. The layout's
// dialog lists them; the last two open their own dialogs.
export const manageState = $state({ crumb: null, app: null });
export const askManage = (crumb, app) => Object.assign(manageState, { crumb, app });
