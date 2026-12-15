# Contributing to SSE Trace

Issues are always welcome. Pull requests are taken after a conversation, so open an issue first and say what you have in
mind. Contributors sign the [CLA](CLA.md).

## Reporting a bug

Please include:

- the browser and its version, the SSE Trace version and the Datastar version
- what you did, what you expected and what happened
- the raw event, if it is about one (open the event and click **Show raw data**)

Streams can contain personal data, tokens and internal addresses. Remove those before you post anything.

## Running it locally

There is no build step and there are no dependencies.

1. Clone the repository, open `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**.
2. After a change, click the reload icon on the extension, reload the page and reopen DevTools.

Errors in the panel itself show up in the panel's own DevTools: undock DevTools into its own window, focus it and press
Cmd+Option+I (Ctrl+Shift+I on Windows and Linux).

## Finding your way around

[ARCHITECTURE.md](ARCHITECTURE.md) describes how the parts fit together and the API features use. In short, a feature is
one JavaScript file and one CSS file under `features/`, linked from `panel.html`, that hooks into the core through
`window.DSPanel`.

## Ground rules

- Plain JavaScript and CSS. No dependencies and no build step.
- No network requests from the extension. What it records stays in the browser.
- No new permissions in `manifest.json` without agreeing on it in the issue first.
- The page must behave the same with the extension on, unless the user asks for something else, such as aborting a stream.
- Text in the panel, comments and documentation are in English.
- Claims about Datastar's behaviour are checked against the free, open source client. Datastar Pro is licensed and is
  never read, copied or used as a source.

## Tests

The tests load the extension in a real Chromium browser, open the real DevTools and use the panel against a small
Datastar page. They need Node 22 and no packages:

```sh
node --test test/extension.test.mjs
```

Google Chrome itself no longer loads extensions from the command line, so the tests look for Chromium, Brave or
[Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/). Point to another one with `BROWSER`:

```sh
BROWSER="/path/to/chromium" node --test test/extension.test.mjs
```

A browser window opens while they run. On a Linux machine without a display, put `xvfb-run -a` in front. The first run
downloads Datastar from its release tag and checks it against a fixed checksum.

## Before you open a pull request

- Run the tests and have them green. They also run on every pull request.
- Add a test when you fix a bug or add a feature.
- Look at the change in both the light and the dark DevTools theme, docked at the bottom and at the side. The tests do
  not check how it looks.

Your first pull request needs a comment that accepts the CLA. [CLA.md](CLA.md) has the exact line.

## Licence

SSE Trace is released under the [MIT licence](LICENSE). You keep the copyright in what you write, and the
[CLA](CLA.md) says what you allow the project to do with it.
