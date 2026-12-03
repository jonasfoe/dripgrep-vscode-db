import type { ExtensionLookupLike } from "./credentialHandoff";

export const DRIPVIEW_EXTENSION_ID = "dripgrep.dripview";
export const DRIPVIEW_OPEN_AT_COMMAND = "dripview.openAt";

export interface DripViewCommandHost {
  extensions: ExtensionLookupLike;
  commands: {
    getCommands(filterInternal?: boolean): Thenable<string[]> | Promise<string[]>;
    executeCommand<T = unknown>(
      command: string,
      ...rest: unknown[]
    ): Thenable<T> | Promise<T>;
  };
  window: {
    showInformationMessage<T extends string>(
      message: string,
      ...items: T[]
    ): Thenable<T | undefined> | Promise<T | undefined>;
  };
}

/**
 * Open a `dripdb://` URI in DripView, activating DripView first if it is
 * installed but still dormant so `dripview.openAt` is registered before
 * checking available commands.
 */
export async function openInDripView(opts: {
  uri: unknown;
  table?: string;
  host: DripViewCommandHost;
}): Promise<boolean> {
  const dripViewExt = opts.host.extensions.getExtension(DRIPVIEW_EXTENSION_ID);
  if (dripViewExt && !dripViewExt.isActive) {
    await dripViewExt.activate();
  }

  const commands = await opts.host.commands.getCommands(true);
  if (commands.includes(DRIPVIEW_OPEN_AT_COMMAND)) {
    await opts.host.commands.executeCommand(DRIPVIEW_OPEN_AT_COMMAND, opts.uri, {
      version: 1,
      table: opts.table,
    });
    return true;
  }

  const choice = await opts.host.window.showInformationMessage(
    "Install DripView (dripgrep.dripview) to browse and query database connections in a table grid.",
    "View DripView in Marketplace"
  );
  if (choice) {
    await opts.host.commands.executeCommand(
      "extension.open",
      DRIPVIEW_EXTENSION_ID
    );
  }
  return false;
}
