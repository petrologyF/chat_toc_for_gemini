# Chat TOC for Gemini

English | [日本語](README.ja.md)

A Chrome extension that shows a table of contents of **your messages** beside a chat on `gemini.google.com`.

This is an unofficial extension. It is not affiliated with or endorsed by Google.

## Features

- **Jump**: click an item to scroll to that message. `Alt+↑` / `Alt+↓` moves to the previous or next one.
- **Search**: the magnifier button filters your questions. Space-separated words must all match.
- **Answer headings**: expand an item to jump to a heading in the answer.
- **Preview**: hover over an item to see the full question and the start of the answer.
- **Rename**: the pencil button gives an item your own name.
- **Export**: **Copy** or **Save** the loaded chat as Markdown.
- Follows light and dark themes. `Esc` clears the search, then closes the panel.

## Install

1. Download `chat_toc_for_gemini.zip` from [Releases](https://github.com/petrologyF/chat_toc_for_gemini/releases) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the unzipped folder.
4. Open a chat on Gemini and click the list button at the top right.

## Privacy

- The extension asks for no permissions, sends nothing over the network, and has no analytics.
- Your own item names and the panel state are stored in the `localStorage` of `gemini.google.com`. The site itself can read them. They are not synced, and clearing site data removes them.
- Exported Markdown contains your chat and its URL. Check it before sharing.

## Limits

- Only messages that are loaded on the page are listed and exported. Scroll up first to include older ones.
- Gemini can change its page at any time, which may break the extension. The selectors are in `SELECTORS` at the top of `content.js`.

## License

[MIT](LICENSE)
