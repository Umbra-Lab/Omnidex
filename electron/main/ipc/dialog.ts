import { BrowserWindow, dialog, ipcMain } from 'electron';

/**
 * Native dialog IPC. Replaces `@tauri-apps/plugin-dialog` open().
 */

interface OpenFolderArgs {
  title?: string;
  defaultPath?: string;
  multi?: boolean;
}

interface OpenFileArgs extends OpenFolderArgs {
  filters?: { name: string; extensions: string[] }[];
}

let registered = false;

function getOwnerWindow(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
}

export function registerDialogIpc(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle('omnidex:dialog:open-folder', async (_e, args: OpenFolderArgs = {}) => {
    const win = getOwnerWindow();
    const result = await (win
      ? dialog.showOpenDialog(win, {
          title: args.title ?? 'Select a folder',
          defaultPath: args.defaultPath,
          properties: args.multi ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
        })
      : dialog.showOpenDialog({
          title: args.title ?? 'Select a folder',
          defaultPath: args.defaultPath,
          properties: args.multi ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
        }));
    if (result.canceled || result.filePaths.length === 0) return null;
    return args.multi ? result.filePaths : result.filePaths[0];
  });

  ipcMain.handle('omnidex:dialog:open-file', async (_e, args: OpenFileArgs = {}) => {
    const win = getOwnerWindow();
    const result = await (win
      ? dialog.showOpenDialog(win, {
          title: args.title ?? 'Select a file',
          defaultPath: args.defaultPath,
          filters: args.filters,
          properties: args.multi ? ['openFile', 'multiSelections'] : ['openFile'],
        })
      : dialog.showOpenDialog({
          title: args.title ?? 'Select a file',
          defaultPath: args.defaultPath,
          filters: args.filters,
          properties: args.multi ? ['openFile', 'multiSelections'] : ['openFile'],
        }));
    if (result.canceled || result.filePaths.length === 0) return null;
    return args.multi ? result.filePaths : result.filePaths[0];
  });
}
