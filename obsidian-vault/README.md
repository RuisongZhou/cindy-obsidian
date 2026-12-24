# Obsidian Vault

Work with local Obsidian notes in Cindy and open vaults on other computers on your account from the sidebar, even when Obsidian is closed.

## Features

- **Cite notes**: Type `@` to pick a note so Cindy can answer with its content.
- **Save content**: Save an AI reply as a note in one click. Partner conversations use each partner's own folder. You can also add `.md` files to your vault.
- **Browse and edit notes**: Expand folders in the sidebar. A note opens in a live-preview editor like Obsidian's, rendered as you read and saved as you type, with clickable wikilinks. When a partner or another program changes the note, the panel picks it up within seconds, tints what was added, leaves what was removed as a struck-through line and says who changed it. Notes changed while you were away get a dot in the folder tree and still show what changed when you open them. Click + to create a note.
- **Open notes from a chat**: Right-click a link to an `.md` file on this computer and choose to open it with Obsidian Vault. The note appears in the current task's right sidebar. The file must be in a registered vault, and Cindy 0.1.200 or newer is required. Opening a vault note with the default app in Cindy also shows it here. You can turn this off under the plugin's configuration, which removes the right-click option too.
- **Ask a partner**: Select text in a note and ask a partner about it, then read the reply and follow up in the panel.
- **Open attachments**. Click a wikilink or Markdown link to a PDF, DOCX, XLSX, or PPTX file in a local vault to open it in the default app on the vault computer.
- **Organize notes**: Ask Cindy to search, edit, manage tags, explore links or edit Canvas boards.
- **Daily Notes**: Add entries and tasks using your existing Daily Note settings.
- **Shortcuts**: Use `/obsidian-capture` to turn a conversation into a note, and `/obsidian-daily` for your Daily Note.

## Get Started

Open **Obsidian Vault** in Cindy's left sidebar (under **More** if the sidebar is full). It reads and writes the files directly, so it opens fastest. When you ask Cindy to open the workbench in a chat, the same workbench appears in the conversation. If your vault isn't listed, click **Add vault** and choose its folder.

Requires Cindy 0.1.146 or newer. Obsidian desktop integration requires Obsidian 1.15.1 or newer.

## Open a vault on another computer

Both computers must be online and signed into the same Cindy account. Use desktop clients with device sync and enable version 1.4.0 or a compatible newer version from the same source on both computers. Update any early test builds that required manual sharing. Marketplace and local development builds cannot communicate. Local vaults still work without device sync.

1. Trusted computers on your account can access vaults registered with Obsidian or the plugin by default. No per-device approval is needed, even after restarting the plugin.
2. Pick a vault under its computer name in the sidebar to browse folders, search, read and follow links. The owner computer determines dates and file locations. Its read-only and folder rules apply to creating and editing notes, daily entries and tasks.
3. To restrict access, select a local vault on the owner computer and check **This computer only** under **Device sharing** in the sidebar settings. This also pauses remote access to registered vaults above or below it in the folder tree, and conversations on other computers cannot read or change them either (version 1.4.7 or later). Other computers may still display content already received. After you enable sharing again, select the vault again on the other computer.

There is no offline replica. Keep unsaved text in the editor if disconnected and check the original note and receipts before retrying. Remote vaults exclude external application launches and changes to owner settings. By default, chat tools and shortcuts use the computer running the task.

When both computers have version 1.5.0 or later, a remote vault also shows who changed what. Changes you have looked at on one computer are no longer marked on the others. You can ask a partner on the current computer about a remote note too: the plugin sends the selected text together with the note (up to 24,000 characters in total). The partner can only answer at that point. To have it change the note, tell it in its conversation.

From Cindy 0.1.204, you can also ask Cindy in a conversation to work on a vault on another computer. Just name the vault; no device details are needed. When Cindy wants to trash a note, overwrite one or replace a board there, the confirmation card appears in your current conversation, and that computer runs the operation after you click.

New notes a partner writes to another computer go to its own folder there, and the edit is recorded under the partner’s name. Both computers need version 1.5.0 or later of the plugin from the same source. Cindy only lets a turn you started yourself work on another computer; scheduled tasks and messages passed on by other tasks cannot.

## Remote editing and downloads

After checking a folder under **Add vault by path**, use **Open temporarily** to leave the default vault unchanged. Unregistered folders opened temporarily stay on this computer until the plugin restarts.

- Edits on separate lines can merge automatically. When the same lines change, compare the vault version and save your edits as a sibling copy to preserve the other version.
- Keep the editor open during interruptions. On reconnect the plugin checks the file revision before saving. Unsaved changes are held in memory and can be lost if you close the view.
- Image previews support files up to 24 MiB. Select a PDF, DOCX, XLSX or PPTX link to save a copy on the receiving computer (up to 64 MiB). Temporary files in the Cindy library are scheduled for immediate cleanup after completion or cancellation. Restart the download if the file changes.
- Search pages and image previews are cached in memory and validated with the owner before reuse. Returning to search after editing refreshes the results.

## Privacy & Safety

- Notes stay on the computer that holds the vault. Remote access uses Cindy device sync to transfer the vault list and requested content. Content that Cindy reads is sent to your selected model. When you ask a partner about selected text, that text and the note’s location go to the partner you choose. For a note on another computer, the note’s content goes along.
- Overwriting a whole note, replacing a whole Canvas board or deleting a note requires your confirmation. Deleted notes move to `.trash`.
- You can make a vault read-only or limit which folders can be written to.
- To show who changed what, the plugin keeps a copy of each note from before Cindy or a partner edited it (up to 512 KB per note, the last 14 days and 400 edits) in its private folder on your computer. It is not written into the vault. When you open the note on another computer on your account, it is sent there to mark the changes, and nowhere else.

## Feedback

Report problems and share ideas on [GitHub Issues](https://github.com/RuisongZhou/cindy-obsidian/issues). Please leave out private note content.
