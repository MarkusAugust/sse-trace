# Contributing to SSE Trace

Issues are always welcome. Pull requests are taken after a conversation, so open an issue first and say what you have in
mind.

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

## Before you open a pull request

There is no automated test suite yet, so try your change by hand:

- in a Chromium browser, against a page that uses Datastar
- in both the light and the dark DevTools theme
- with DevTools docked at the bottom and at the side
- with a long-lived stream, an aborted stream and an error response, if you touched `inject.js`

Describe what you tried in the pull request.

## Licence

SSE Trace is released under the [MIT licence](LICENSE). By contributing you agree that your contribution is released under
the same licence.
