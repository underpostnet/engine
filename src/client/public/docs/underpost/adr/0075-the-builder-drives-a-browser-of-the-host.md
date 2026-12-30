# ADR 0075 — The Builder drives a browser of the host

## Status

Accepted for the code on 2026-12-28. The unit tests drive a hidden browser. The Cyberia journeys did not run on a full
stack yet.

## Context

- A pod of the cluster ran a Playwright script and copied one file back. No person saw the browser.
- The Cyberia browser suites each had a copy of the code that finds and starts a browser.
- A check of a whole stack must take the way of a user. A check of an API does not find a menu that does not open.

## Decision

1. **Playwright is a module of the Builder.** `@underpostnet/pwa-builder/playwright` finds, installs and starts the browser,
   and runs a journey. The cluster has no Playwright manifest, and the Underpost CLI has no Playwright option.
2. **The browser runs on the host, in a visible window.** A test that no person watches sets `headless: true`.
3. **The application owns the dependency.** `playwright-core` is an optional peer of the Builder. It downloads no browser at
   install; `pwa-builder browser install` does.
4. **A journey acts as a person.** It moves the pointer, clicks and types. A target is a control that the page shows. A
   journey calls no API, writes no state and opens no internal address.
5. **The backend is not a part of a journey.** The workflow of the product checks the stack, then gives the journey an
   address and an account. The same journey runs on each runtime.
6. **The product owns its journeys.** The platform suite walks only the menu of an application.

## Consequences

- A journey needs a desktop session on the host that runs it.
- A journey is slow, because it keeps the pace of a person. No CI run selects it without its address.
- The game client is a canvas. Its journey finds each control by its colour, so a new colour of a control changes
  `test/cyberia/support/game-client.js`.
