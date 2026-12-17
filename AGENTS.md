# Working on Terret

Terret is a Windows x64 npm workspace. Read the [architecture](docs/development/architecture.md) and follow the nearest implementation and tests. Use Node.js 24 and run commands from the root.

```
npm ci
npm run typecheck
npm test
npm test -- <file>
npm run dev
```

Replace `<file>` with a path such as `apps/server/test/sessions.test.ts`. The Electron renderer test needs a desktop session.

## Writing code

- Keep Terret modular. The app talks to agents only through the shared harness layer, each adapter holds only what is specific to its CLI, and adding a harness or feature should mean adding a module, not editing the ones that already exist. Keep the same separation everywhere else: one job per package, and shared code in one place.
- Make the smallest change that solves the problem. Avoid unrelated refactoring, renaming and formatting. Explain any wider changes in the PR. Add a regression test for a fix.
- Give each file one purpose. Put code where that job already lives. Use erasable TypeScript, name things for what they do and explain why in comments.
- Delete unused code. Skip speculative options, fallbacks, guards and abstractions. Record the last verified CLI release in each built-in adapter’s `testedVersion`. Keep working CLIs usable and check technical requirements only where needed. Test failures the caller or API can produce.
- In `apps/client`, the renderer talks to the server only through `packages/client-sdk` and `packages/protocol`, and to the OS only through preload.
- Validate external input at the boundary. Define new fields in the protocol's Zod schemas first. Check requests, results and events, then update routes, SDK consumers and UI.
- In `apps/server`, route session input through `session-input.ts` and queue writes through `TurnQueue`. Access agent CLIs only through `Harness` in `packages/harness-api`.
- Keep CLI specifics in the adapter. Put shared harness helpers in `harness-api`, OS code in `platform` and Git code in `git`. Leave sign-in to the CLI. Never collect or log credentials or include them in fixtures or snapshots.
- Never compare literal harness IDs outside their adapter. Ask the adapter through `describeHarness` and use `effectiveCapabilities` in the renderer. Update every adapter's capability declaration when adding a shared capability.
- Follow [Add an agent](CONTRIBUTING.md#add-an-agent) to register an adapter.
- Reuse helpers, UI primitives and tokens. Follow the [UI guidelines](docs/ui-guidelines.md). Give shared features one control and hide unsupported actions. Check focus, both themes and harness colors.

## Pitfalls

- Never rewrite files through PowerShell 5 `Get-Content` and `Set-Content`. The defaults can corrupt UTF-8.
- Never hand-edit `packages/harness-codex/src/generated`. Use the Codex CLI version in `packages/harness-codex/src/generated/VERSION`. Run `npm run generate -w @terret/harness-codex`.
- Get the maintainer's agreement before adding dependencies.
- [Live CLI tests](CONTRIBUTING.md#live-tests) are opt-in and use your account quota. Ask before running them.
- Never edit a shipped migration in `packages/store/src/migrations.ts`. Append a migration that preserves user data.

Use a short imperative commit subject with an area prefix. Explain non-obvious behavior in the body. Follow the [PR checklist](.github/pull_request_template.md).
