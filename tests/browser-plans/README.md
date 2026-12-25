# Plans in the app, in a real browser

The real plan screen, note, line, refusal toast and router in Chromium, with a stand-in for the app's store plugin, for the
server functions and for the sign-in. No network, no account, no Apple.

```
bun tests/browser-plans/build.ts && node tests/browser-plans/run.mjs [picture folder]
```

Styles come from the last `vite build` when there is one. `PLAYWRIGHT_MODULE` may name the path of Playwright's `index.mjs`, `CHROMIUM` a browser.
