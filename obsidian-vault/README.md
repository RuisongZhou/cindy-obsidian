# Obsidian Vault

Work with your local Obsidian notes in Cindy, even when Obsidian is closed.

## Features

- **Cite notes**: Type `@` to pick a note so Cindy can answer with its content.
- **Save content**: Save an AI reply as a note in one click. Partner conversations use each partner's own folder. You can also add `.md` files to your vault.
- **Browse and edit notes**: Expand folders in the sidebar. A note opens in a live-preview editor like Obsidian's, rendered as you read and saved as you type, with clickable wikilinks. When a partner or another program changes the note, the panel picks it up within seconds, tints what was added, leaves what was removed as a struck-through line and says who changed it. Notes changed while you were away get a dot in the folder tree and still show what changed when you open them. Click + to create a note.
- **Ask a partner**: Select text in a note and ask a partner about it, then read the reply and follow up in the panel.
- **Open attachments**. Click a wikilink or Markdown link to a PDF, DOCX, XLSX, or PPTX file in your vault to open it in the default app on the vault computer.
- **Organize notes**: Ask Cindy to search, edit, manage tags, explore links or edit Canvas boards.
- **Daily Notes**: Add entries and tasks using your existing Daily Note settings.
- **Shortcuts**: Use `/obsidian-capture` to turn a conversation into a note, and `/obsidian-daily` for your Daily Note.

## Get Started

Open **Obsidian Vault** in Cindy's left sidebar (under **More** if the sidebar is full). It reads and writes the files directly, so it opens fastest. When you ask Cindy to open the workbench in a chat, the same workbench appears in the conversation. If your vault isn't listed, click **Add vault** and choose its folder.

Requires Cindy 0.1.146 or newer. Obsidian desktop integration requires Obsidian 1.15.1 or newer.

## Privacy & Safety

- The plugin reads and writes notes on your computer and makes no external network connections of its own. Content that Cindy reads is sent to your selected model. When you ask a partner about selected text, that text and the note’s location go to the partner you choose.
- Overwriting a whole note, replacing a whole Canvas board or deleting a note requires your confirmation. Deleted notes move to `.trash`.
- You can make a vault read-only or limit which folders can be written to.
- To show who changed what, the plugin keeps a copy of each note from before Cindy or a partner edited it (up to 512 KB per note, the last 14 days and 400 edits) in its private folder on your computer. It is not written into the vault and is not sent anywhere.

## Feedback

Report problems and share ideas on [GitHub Issues](https://github.com/RuisongZhou/cindy-obsidian/issues). Please leave out private note content.
