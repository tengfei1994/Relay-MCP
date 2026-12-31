# Architecture checks

Install both dependency sets with `npm ci` and `npm ci --prefix frontend`.
Run the following commands from the repository root.

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | Backend and React source, without emitting files |
| `npm run check:architecture` | Static relative TypeScript imports and re-exports in both source trees |
| `npm test` | MCP registration boundary and the Node test suite |
| `npm run build` | Backend compilation and Vite production bundle |
| `npm run test:wiki-retention` | Archive recovery, scheduled workers, visibility and HTTP authorization |

## Dependency rules

- Only the frontend entry point imports App. Components use `context/AuthContext`. App owns session restoration and provides the value.
- Avoid static cycles. The check prints import paths to help locate a cycle. It excludes type-only declarations, dynamic imports, package imports and CommonJS calls.
- Domain and shared code must not import the HTTP or MCP adapters. Keep transport-specific validation and responses in the adapters.
- Register Knowledge route groups on the existing Fastify instance after its access hook. Keep Knowledge SQL and transactions in `src/knowledge`. The HTTP adapter handles identity, live authorization, validation, cancellation and response projection.
- `tests/fixtures/knowledge-routes.txt` records methods, paths, authentication and explicit body limits in registration order. Compare intentional API changes against this list. Run `node --import tsx --test tests/product-import-http.test.ts` to check the route contract and both import retry endpoints.

At the #135 baseline the authentication imports produced 14 back edges during traversal. The target is zero cycles and zero domain-to-transport imports. Module counts are informational.

## Windows verification

Use a Visual Studio Developer PowerShell with the .NET Framework 4.8 targeting pack.

```powershell
msbuild agent/windows/tests/AgentProtocolTests.csproj /p:Configuration=Release /nologo
./agent/windows/tests/bin/Release/AgentProtocolTests.exe
npm run test:wiki-retention
```

Windows archive tests exercise the real PowerShell ACL and durable file publication paths. A restricted shell can prevent those operations. Keep the backup and rollback assertions enabled. The worker reports only the operation, failure category and exit code to the application logger. HTTP clients continue to receive generic errors.
